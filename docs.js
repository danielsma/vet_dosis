/* =====================================================================
   VetDosis Offline — docs.js
   Generadores de documentos 100% offline y sin dependencias:
     · VetDocs.xlsx(sheets)  → Blob .xlsx (Excel / Google Sheets / LibreOffice)
     · VetDocs.pdf()         → constructor simple de PDF (A4, Helvetica)
     · VetDocs.download(blob, nombre)
   ===================================================================== */
'use strict';

const VetDocs = (() => {
  /* ------------------------------------------------------------------
     ZIP (sin compresión, método "store") — base del formato .xlsx
     ------------------------------------------------------------------ */
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zip(files, type) {
    const enc = new TextEncoder();
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = [];
    const central = [];
    let offset = 0;

    files.forEach((f) => {
      const name = enc.encode(f.name);
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      const crc = crc32(data);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // nombres en UTF-8
      lh.setUint16(8, 0, true);      // sin compresión
      lh.setUint16(10, dosTime, true);
      lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true);
      lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), name, data);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true);
      ch.setUint16(12, dosTime, true);
      ch.setUint16(14, dosDate, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);

      offset += 30 + name.length + data.length;
    });

    const cdSize = central.reduce((s, p) => s + p.length, 0);
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, files.length, true);
    eocd.setUint16(10, files.length, true);
    eocd.setUint32(12, cdSize, true);
    eocd.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(eocd.buffer)], { type });
  }

  /* ------------------------------------------------------------------
     XLSX
     sheets = [{ name, columns: [{ header, width, type }], rows: [[...]] }]
     type: 'text' | 'int' | 'num' | 'clp' | 'date' (valor Date o ISO)
     ------------------------------------------------------------------ */
  function xmlEsc(s) {
    return String(s == null ? '' : s)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function colName(i) {
    let s = '';
    i += 1;
    while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
    return s;
  }

  /** Fecha → número de serie de Excel (hora local). */
  function excelDate(v) {
    const d = v instanceof Date ? v : new Date(v);
    if (isNaN(d)) return null;
    return (d.getTime() - d.getTimezoneOffset() * 60000) / 86400000 + 25569;
  }

  // Estilos: 0 normal · 1 encabezado · 2 CLP · 3 decimal · 4 fecha · 5 entero · 6 texto ajustado
  const STYLE = { text: 6, int: 5, num: 3, clp: 2, date: 4 };

  function sheetXml(sheet) {
    const cols = sheet.columns;
    const out = [];
    out.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
    out.push('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">');
    out.push('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>');
    out.push('<sheetFormatPr defaultRowHeight="15"/>');
    out.push('<cols>' + cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join('') + '</cols>');
    out.push('<sheetData>');
    out.push('<row r="1">' + cols.map((c, i) =>
      `<c r="${colName(i)}1" s="1" t="inlineStr"><is><t>${xmlEsc(c.header)}</t></is></c>`).join('') + '</row>');
    sheet.rows.forEach((row, ri) => {
      const r = ri + 2;
      const cells = row.map((v, ci) => {
        const ref = colName(ci) + r;
        const type = (cols[ci] && cols[ci].type) || 'text';
        if (v == null || v === '') return '';
        if (type === 'date') {
          const n = excelDate(v);
          return n == null ? '' : `<c r="${ref}" s="4"><v>${n}</v></c>`;
        }
        if (type !== 'text' && typeof v === 'number' && isFinite(v)) {
          return `<c r="${ref}" s="${STYLE[type]}"><v>${v}</v></c>`;
        }
        return `<c r="${ref}" s="6" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
      }).join('');
      out.push(`<row r="${r}">${cells}</row>`);
    });
    out.push('</sheetData>');
    if (sheet.rows.length) out.push(`<autoFilter ref="A1:${colName(cols.length - 1)}${sheet.rows.length + 1}"/>`);
    out.push('<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>');
    out.push('</worksheet>');
    return out.join('');
  }

  function xlsx(sheets) {
    const names = sheets.map((s, i) => (String(s.name || `Hoja${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)));
    const files = [];
    files.push({ name: '[Content_Types].xml', data:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      '</Types>' });
    files.push({ name: '_rels/.rels', data:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>' });
    files.push({ name: 'xl/workbook.xml', data:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets>' + names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets>' +
      '<definedNames>' + sheets.map((s, i) => s.rows.length
        ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xmlEsc(names[i])}'!$A$1:$${colName(s.columns.length - 1)}$${s.rows.length + 1}</definedName>` : '').join('') + '</definedNames>' +
      '</workbook>' });
    files.push({ name: 'xl/_rels/workbook.xml.rels', data:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      '</Relationships>' });
    files.push({ name: 'xl/styles.xml', data:
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<numFmts count="3"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0"/><numFmt numFmtId="165" formatCode="dd-mm-yyyy hh:mm"/><numFmt numFmtId="166" formatCode="0.00"/></numFmts>' +
      '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
      '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF4F5E35"/><bgColor indexed="64"/></patternFill></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="7">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf>' +
      '</cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>' });
    sheets.forEach((s, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s) }));
    return zip(files, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  }

  /* ------------------------------------------------------------------
     PDF (A4, fuentes estándar Helvetica con WinAnsiEncoding → tildes y ñ OK)
     Coordenadas en puntos con origen ARRIBA a la izquierda (y crece hacia abajo).
     ------------------------------------------------------------------ */
  const W_REG = '278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500'.split(',').map(Number);
  const W_BOLD = '278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556'.split(',').map(Number);

  const WIN_EXTRA = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
    0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98,
    0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F, 0x2212: 0x2D,
    0x00A0: 0x20, 0x2192: 0x3E /* → se imprime como > */
  };

  /** Texto Unicode → códigos WinAnsi (descarta emojis y símbolos no soportados). */
  function toWinAnsi(str) {
    const out = [];
    for (const ch of String(str == null ? '' : str)) {
      const cp = ch.codePointAt(0);
      if (cp === 0x2192) { out.push(0x2D, 0x3E); continue; } // → como "->"
      if (WIN_EXTRA[cp] != null) out.push(WIN_EXTRA[cp]);
      else if ((cp >= 0x20 && cp < 0x7F) || (cp >= 0xA0 && cp <= 0xFF)) out.push(cp);
    }
    return out;
  }

  function hexRgb(hex) {
    const h = String(hex || '#000').replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map((v) => v.toFixed(3)).join(' ');
  }

  function pdf() {
    const PW = 595.28, PH = 841.89;
    const pages = [];
    const images = [];   // { bytes: Uint8Array (JPEG), width, height }
    let cur = null;
    const f2 = (n) => (Math.round(n * 100) / 100).toString();

    function addPage() { cur = []; pages.push(cur); return api; }
    function setPage(i) { cur = pages[i]; return api; }

    function textWidth(str, size = 10, bold = false) {
      const w = bold ? W_BOLD : W_REG;
      return toWinAnsi(str).reduce((s, c) => s + (c >= 32 ? w[c - 32] || 556 : 0), 0) * size / 1000;
    }

    function text(x, y, str, o = {}) {
      const size = o.size || 10;
      const bold = !!o.bold;
      const codes = toWinAnsi(str);
      if (!codes.length) return api;
      let tx = x;
      const w = textWidth(str, size, bold);
      if (o.align === 'right') tx = x - w;
      else if (o.align === 'center') tx = x - w / 2;
      let lit = '';
      codes.forEach((c) => {
        if (c === 0x28 || c === 0x29 || c === 0x5C) lit += '\\' + String.fromCharCode(c);
        else lit += String.fromCharCode(c);
      });
      cur.push(`BT ${hexRgb(o.color || '#222222')} rg /${bold ? 'F2' : 'F1'} ${f2(size)} Tf ${f2(tx)} ${f2(PH - y)} Td (${lit}) Tj ET`);
      return api;
    }

    function rect(x, y, w, h, o = {}) {
      const ops = [];
      if (o.fill) ops.push(`${hexRgb(o.fill)} rg`);
      if (o.stroke) ops.push(`${hexRgb(o.stroke)} RG ${f2(o.lineWidth || 0.8)} w`);
      ops.push(`${f2(x)} ${f2(PH - y - h)} ${f2(w)} ${f2(h)} re`);
      ops.push(o.fill && o.stroke ? 'B' : o.fill ? 'f' : 'S');
      cur.push('q ' + ops.join(' ') + ' Q');
      return api;
    }

    /** Rectángulo con esquinas redondeadas (relleno). */
    function rrect(x, y, w, h, r, o = {}) {
      const k = 0.5523 * r, X = x, Y = PH - y - h;
      cur.push(`q ${hexRgb(o.fill || '#ffffff')} rg ${f2(X + r)} ${f2(Y)} m ${f2(X + w - r)} ${f2(Y)} l `
        + `${f2(X + w - r + k)} ${f2(Y)} ${f2(X + w)} ${f2(Y + r - k)} ${f2(X + w)} ${f2(Y + r)} c ${f2(X + w)} ${f2(Y + h - r)} l `
        + `${f2(X + w)} ${f2(Y + h - r + k)} ${f2(X + w - r + k)} ${f2(Y + h)} ${f2(X + w - r)} ${f2(Y + h)} c ${f2(X + r)} ${f2(Y + h)} l `
        + `${f2(X + r - k)} ${f2(Y + h)} ${f2(X)} ${f2(Y + h - r + k)} ${f2(X)} ${f2(Y + h - r)} c ${f2(X)} ${f2(Y + r)} l `
        + `${f2(X)} ${f2(Y + r - k)} ${f2(X + r - k)} ${f2(Y)} ${f2(X + r)} ${f2(Y)} c f Q`);
      return api;
    }

    /** Imagen JPEG (bytes) dibujada en la caja x, y, w, h. */
    function image(img, x, y, w, h) {
      let idx = images.indexOf(img);
      if (idx < 0) { images.push(img); idx = images.length - 1; }
      cur.push(`q ${f2(w)} 0 0 ${f2(h)} ${f2(x)} ${f2(PH - y - h)} cm /Im${idx + 1} Do Q`);
      return api;
    }

    function line(x1, y1, x2, y2, o = {}) {
      cur.push(`q ${hexRgb(o.color || '#cccccc')} RG ${f2(o.width || 0.8)} w ${o.dash ? '[3 2] 0 d ' : ''}${f2(x1)} ${f2(PH - y1)} m ${f2(x2)} ${f2(PH - y2)} l S Q`);
      return api;
    }

    /** Divide un texto en líneas que caben en `maxW`. */
    function wrap(str, maxW, size = 10, bold = false) {
      const words = String(str == null ? '' : str).split(/\s+/).filter(Boolean);
      const lines = [];
      let ln = '';
      words.forEach((w) => {
        const t = ln ? ln + ' ' + w : w;
        if (textWidth(t, size, bold) <= maxW || !ln) ln = t;
        else { lines.push(ln); ln = w; }
      });
      if (ln) lines.push(ln);
      // Palabras individuales demasiado largas: cortar por caracteres
      return lines.flatMap((l) => {
        if (textWidth(l, size, bold) <= maxW) return [l];
        const res = []; let s = '';
        for (const ch of l) { if (textWidth(s + ch, size, bold) > maxW && s) { res.push(s); s = ch; } else s += ch; }
        if (s) res.push(s);
        return res;
      });
    }

    function output() {
      const objs = [];
      objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
      objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
      objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
      const kids = [];
      const imgBase = 5 + pages.length * 2;
      const xobj = images.length
        ? ` /XObject << ${images.map((_, k) => `/Im${k + 1} ${imgBase + k} 0 R`).join(' ')} >>` : '';
      images.forEach((img, k) => {
        let bin = '';
        for (let i = 0; i < img.bytes.length; i++) bin += String.fromCharCode(img.bytes[i]);
        objs[imgBase + k] = `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bin.length} >>\nstream\n${bin}\nendstream`;
      });
      pages.forEach((ops, i) => {
        const pageId = 5 + i * 2, contId = 6 + i * 2;
        const stream = ops.join('\n');
        objs[contId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
        objs[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${xobj} >> /Contents ${contId} 0 R >>`;
        kids.push(`${pageId} 0 R`);
      });
      objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
      let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
      const offsets = [];
      for (let i = 1; i < objs.length; i++) {
        offsets[i] = out.length;
        out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
      }
      const xref = out.length;
      out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
      for (let i = 1; i < objs.length; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
      out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
      const bytes = new Uint8Array(out.length);
      for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xFF;
      return new Blob([bytes], { type: 'application/pdf' });
    }

    const api = { W: PW, H: PH, addPage, setPage, text, rect, rrect, image, line, wrap, textWidth, output, pageCount: () => pages.length };
    return api;
  }

  /* ------------------------------------------------------------------
     Descarga de archivos (con respaldo para compartir en móviles)
     ------------------------------------------------------------------ */
  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  /* ------------------------------------------------------------------
     App Android (Capacitor): detección y acceso a plugins nativos
     ------------------------------------------------------------------ */
  function cap() { return (typeof window !== 'undefined' && window.Capacitor) || null; }
  function isNative() {
    const c = cap();
    if (!c) return false;
    if (typeof c.isNativePlatform === 'function') return c.isNativePlatform();
    return typeof c.getPlatform === 'function' && c.getPlatform() !== 'web';
  }
  function plugin(name) {
    const c = cap();
    if (!c) return null;
    if (c.Plugins && c.Plugins[name]) return c.Plugins[name];
    return typeof c.registerPlugin === 'function' ? c.registerPlugin(name) : null;
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  /**
   * Entrega un archivo al usuario.
   *  · Navegador: descarga directa.
   *  · App Android: lo guarda en la caché de la app y abre "Compartir"
   *    (Guardar en Archivos/Drive, WhatsApp, correo…).
   * Devuelve 'downloaded' | 'shared' | 'cancelled'.
   */
  async function save(blob, filename, title) {
    if (!isNative()) { download(blob, filename); return 'downloaded'; }
    const FS = plugin('Filesystem'), SH = plugin('Share');
    const data = await blobToBase64(blob);
    const res = await FS.writeFile({ path: filename, data, directory: 'CACHE', recursive: true });
    try {
      await SH.share({ title: title || filename, dialogTitle: title || 'Guardar o enviar', files: [res.uri] });
      return 'shared';
    } catch (e) {
      if (/cancel/i.test(String((e && e.message) || e))) return 'cancelled';
      throw e;
    }
  }

  async function share(blob, filename, title) {
    try {
      const file = new File([blob], filename, { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: title || filename });
        return true;
      }
    } catch (e) { if (e && e.name === 'AbortError') return true; }
    return false;
  }

  return { xlsx, pdf, download, save, share, crc32, zip, isNative, plugin };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = VetDocs;
