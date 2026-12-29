# VetDosis Offline 🐾

App móvil (PWA) **100% offline** para clínica veterinaria a domicilio:

1. **Calculadora de dosis** para perros y gatos (mL, gotas, tabletas, mg y dosis fija), con resultado exacto y redondeado práctico.
2. **Boleta / cotización**, con las reglas de cobro `por_ml`, `por_frasco` y `por_unidad` en pesos chilenos (CLP), descuento en % o monto, y PDF descargable.
3. **Historial de boletas** guardado en el teléfono, con búsqueda, filtro por fechas, eliminación de boletas erróneas y exportación a Excel (.xlsx).
4. **Stock local**: cada boleta guardada descuenta stock de forma temporal (sin tocar el CSV) hasta que subas los datos a tu base de datos real.

Sin dependencias externas, sin build y sin servidor. El catálogo se importa desde un `.csv` y queda guardado en el teléfono (IndexedDB, con respaldo en localStorage).

## Archivos

```
index.html        Interfaz (4 pestañas: Calculadora, Boleta, Historial, Catálogo)
styles.css        Estilos mobile-first, tema claro/oscuro
app.js            Lógica: CSV, cálculo clínico, cobro, boleta, historial, stock y persistencia
docs.js           Generadores offline de PDF (boleta) y Excel .xlsx (historial), sin librerías
manifest.json     Configuración PWA (start_url y scope "./")
sw.js             Service Worker cache-first
icons/            Íconos locales (SVG + PNG)
.nojekyll         Hace que GitHub Pages sirva los archivos tal cual
```

## Publicar en GitHub Pages

1. Crea un repositorio nuevo en GitHub (por ejemplo `vetdosis`).
2. Sube **todo el contenido de esta carpeta** a la raíz del repositorio, incluyendo `icons/` y `.nojekyll`.
   - Desde la web: *Add file → Upload files*, arrastra los archivos y confirma.
3. Ve a **Settings → Pages**.
4. En *Source*, elige **Deploy from a branch**, la rama `main` y la carpeta `/ (root)`. Guarda.
5. Espera 1 o 2 minutos. La app quedará en `https://TU-USUARIO.github.io/vetdosis/`.

> Si el repositorio es público, la app también lo es. Eso no expone tus precios: el CSV se importa **en cada teléfono** y no se sube al repositorio.

## Instalar en Android

1. Abre la URL en **Chrome** con internet (solo la primera vez).
2. Menú ⋮ → **Agregar a pantalla de inicio** (o **Instalar app**). También puedes usar el botón *Instalar en este teléfono* de la pestaña **Catálogo / CSV**.
3. Abre la app desde el ícono y, en **Catálogo / CSV**, importa tu archivo `.csv`.
4. Desde ese momento funciona en modo avión. El catálogo y la boleta en curso se mantienen aunque cierres la app o reinicies el teléfono.

## Formato del CSV

Codificación UTF-8 (con o sin BOM; también acepta Windows-1252 de Excel), separador `;`, decimales con punto o coma y campos entre comillas. Debe tener estas 18 columnas (el orden puede variar porque se leen por nombre):

```
id;nombre;categoria;tipo_item;unidad_admin;tipo_concentracion_origen;concentracion_texto;concentracion_normalizada_mg;gotas_por_ml;dosis_min_perro_mg_kg;dosis_max_perro_mg_kg;dosis_min_gato_mg_kg;dosis_max_gato_mg_kg;permite_fraccionar;unidad_cobro;precio_venta;stock_actual;volumen_envase_ml
```

Cada importación **reemplaza** el catálogo anterior. Las filas con problemas se informan como observaciones y no bloquean la carga.

## Reglas de cálculo

| Unidad | Fórmula | Redondeo práctico |
|---|---|---|
| `ml` | mg totales ÷ concentración | 0.01 mL si < 0.1 mL · 0.05 mL si < 1 mL · 0.1 mL si ≥ 1 mL |
| `gotas` | mL × gotas_por_ml (20 por defecto) | Enteros (mínimo 1) |
| `tableta` | mg totales ÷ mg por tableta | Múltiplos de 0.5 si `permite_fraccionar = 1`; si no, hacia arriba |
| `mg` | peso × dosis | 0.1 mg (< 10 mg) · 1 mg |
| `dosis_fija` | 1 unidad por aplicación | Cantidad ajustable |

- La dosis inicial es la **mínima** del rango. Puedes elegir Media o Máxima, o escribir otro valor (si queda fuera del rango aparece una alerta).
- Para cobrar se usa siempre el valor **redondeado**, que se puede ajustar con − / + antes de agregarlo a la boleta.
- **por_ml:** mL redondeados × precio.
- **por_frasco:** `ceil(mL ÷ volumen_envase_ml)` envases completos × precio.
- **por_unidad:** unidades (o tabletas) × precio.
- El stock bajo (≤ 2) o en 0 se muestra como etiqueta informativa. Nunca bloquea el cálculo ni la boleta.

## App Android (APK) — Dosis PiaVet

La misma app se empaqueta como APK con [Capacitor](https://capacitorjs.com/), con todos los archivos adentro (no necesita internet ni hosting).

- **Flujo de actualización:** aprobar un cambio en `main` publica solo la **versión web** (GitHub Pages) para probarla en el navegador. El **APK** se publica a mano cuando la prueba está OK: Actions → *APK Android (Dosis PiaVet)* → *Run workflow*. Queda en **Releases** como `Dosis-PiaVet-X.Y.Z.apk`. Cada pull request compila el APK como verificación.
- **Versión:** se toma de `APP_VERSION` en `app.js`. Para sacar una actualización, sube ese número (p. ej. `1.2.0` → `1.2.1`). El `versionCode` se calcula solo (1.2.1 → 10201).
- **Actualizar en el teléfono:** instalar el APK nuevo encima del anterior; conserva los datos.
- **Firma:** secretos del repositorio `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD` y `KEY_ALIAS`. Usar siempre la misma llave; sin ella no se puede actualizar sin desinstalar (y desinstalar borra los datos).
- **Archivos:** en el APK, PDF, Excel y respaldos se entregan con la hoja *Compartir* de Android (Guardar en Archivos/Drive, WhatsApp, correo…).
- Nombre visible: **Dosis PiaVet** · Autor: **dsibma** · Identificador interno: `cl.dsibma.app` (no cambiar: si cambia, Android la trata como otra app y no se actualiza encima).

## Servicios (servicios.csv)

El **único** catálogo de servicios es `servicios.csv`, que **se sube aparte** en la app (Catálogo → Servicios → Importar servicios.csv). La app no trae servicios precargados. Los servicios que vengan en el CSV de productos se ignoran. Columnas: `codigo, orden, categoria, nombre, descripcion_incluye, se_cobra_aparte, precio_con_iva, costo_directo_neto, incluye_traslado, tipo_cobro, aplica_descuento_combo, precio_desde, a_cotizar, recibe_recargo_horario, activo, notas_internas`.

- Se buscan y cobran por **código** (B1, P3, S2…). `costo_directo_neto` y `notas_internas` nunca se muestran ni salen en PDF/resumen.
- `activo = false` → no se ofrece. `precio_desde` → "Desde $X" (valor editable en la boleta). Sin precio + `a_cotizar` → "A cotizar".
- Reglas: un solo servicio base por visita (B1/B2/B3; agregar otro lo reemplaza, p. ej. B3 → B1). B4C/B4P para la 2ª mascota. X1S/X1M/X1G/X3 ya incluyen la visita (quitan la base). Sedación según peso: <10 kg S1, 10–25 kg S2, >25 kg S3.
- Insumos básicos (jeringas, agujas, algodón, gasas, guantes, tórulas) se agregan sin cobro (descuentan stock).
- **Catálogo → Servicios → ⚙ Configurar servicios:** ver todos (activos e inactivos), editar cualquier campo, crear, activar/desactivar con un interruptor y eliminar. Muestra el margen (precio neto sin IVA − costo). Los cambios quedan en el teléfono (y en el respaldo).
- **Exportar / Importar servicios.csv** (mismo formato de 16 columnas) y **Quitar catálogo de servicios**.

## Pestaña Servicios: descuentos y recargos (v1.5)

La pestaña **Servicios** tiene tres secciones: **Servicios** (subir/editar servicios.csv), **Descuentos** y **Recargos**, cada una con una tabla resumen y reglas editables.

- **Descuentos:** servicios adicionales (combo: 2 → 10 %, 3 o más → 15 %, solo servicios con "aplica descuento combo"; cada servicio cuenta por mascota), más de una mascota (repetir B1/B2/B3 → B4C/B4P), packs (H1+H2+H3 → H4), teleconsulta abonable (R1 dentro de 48 h, por nombre de paciente en el historial o en la misma boleta) y descuentos predefinidos.
- **Recargos:** horario normal / extendido (+25 %) / urgencia (+50 %) solo sobre servicios con "recibe recargo horario", con sugerencia según día y hora; zonas con monto fijo por visita; cargo mínimo por medicamento aplicado ($1.500 si cuesta menos); exámenes de laboratorio (costo + 30 %).
- **En la Boleta**, la app detecta lo que aplica y pregunta: *"Aplica descuento por: … ¿Desea incluirlo?"*. Horario y zona se eligen con botones. Los predefinidos aparecen en el cuadro Descuento.
- PDF, resumen, historial y Excel muestran cada descuento, recargo y abono por separado.
- **Todo en un solo servicios.csv:** además de las 16 columnas de servicios, el archivo acepta 2 columnas opcionales al final, `condicion` y `valor`, y filas de reglas identificadas por `tipo_cobro`:

| tipo_cobro | condicion | valor | Ejemplo |
|---|---|---|---|
| `regla_combo` | N° mínimo de servicios | % | `DC3 … 3, 15` |
| `regla_mascota` | servicio base repetido | servicio a cobrar | `B1 → B4C` |
| `regla_pack` | componentes (`H1+H2+H3`) | código del pack | `H4` |
| `regla_abono` | servicio a abonar | horas de plazo | `R1, 48` |
| `regla_predefinido` | `combo` / `servicios` / `total` | `10%` o `$5000` | |
| `recargo_horario` | `normal` / `extendido` / `urgencia` | % | `REC-URG … 50` |
| `recargo_zona` | — | monto | `Z1 … 5000` |
| `regla_minimo` | — | monto mínimo por medicamento | `MIN … 1500` |
| `regla_lab` | — | % de margen | `LAB … 30` |

  Al importar, las secciones presentes en el archivo reemplazan las de la app; las que no vienen no cambian. "Exportar servicios.csv" incluye servicios y reglas.
  Cada regla conserva el código, nombre, explicación y orden con que vino en el archivo, así que exportar devuelve el mismo servicios.csv (compatible con vet_app). Las reglas inactivas de combo, mascota, packs, zonas y predefinidos no se guardan en el teléfono.

## Ítems incluidos en un servicio e insumos (v1.8)

- **CSV de productos:** además de las 18 columnas, acepta 2 opcionales al final (vet_app las agrega): `incluido_en` (servicios que incluyen el ítem, ej. `S1+S2+S3`) y `mostrar_tutor` (`1` = sale en la boleta sin precio · `0` = oculto). Un CSV sin esas columnas sigue funcionando y conserva lo configurado en el teléfono.
- **Categorías propias** (ej. `Sedantes`) se muestran con su nombre y se calculan como medicamento. **Insumos** (`tipo_item = insumo`) se buscan con el filtro *Insumos*, no se cobran y descuentan stock.
- **En la boleta:** si un servicio está en la boleta (ej. S1) y agregas un ítem que ese servicio incluye, la línea sale **"Incluido en el servicio S1"**, sin precio. Los ocultos (jeringas, guantes) no salen en el resumen ni en el PDF, pero sí en el historial, el Excel y el stock. En cada línea: *Ocultar / Mostrar* y *Cobrar aparte*. Si quitas el servicio, el ítem vuelve a cobrarse.
- **Servicios → Configurar → editar servicio → "Medicamentos e insumos incluidos":** agregar o quitar ítems y elegir 👁 / 🙈. Si después importas un CSV de vet_app con estas columnas, manda lo del CSV.

## Lectura de archivos (v1.8.2)

Los CSV que empiezan con la marca UTF-8 (BOM, como los exporta vet_app) se leen siempre como UTF-8. Si el archivo trae algún carácter dañado (por ejemplo, porque otra app lo abrió y lo guardó), se importa igual y avisa en qué filas aparece «�». Antes, un solo carácter dañado hacía leer todo el archivo con otra codificación y fallaba con "Faltan columnas en el CSV: id".

## Respaldo de datos

Catálogo → Almacenamiento → **Respaldar datos** genera `dosis_piavet_respaldo_AAAA-MM-DD_HHMM.json` con todo (catálogo, historial, boleta, ajustes y logo). **Restaurar respaldo** lo carga en otro teléfono o en el APK, reemplazando los datos actuales.

## Novedades v1.1

- **Peso una sola vez:** la especie y el peso se ingresan solo en la barra del paciente (Calculadora). La boleta los muestra y enlaza para editarlos. Al finalizar o limpiar una boleta, el peso queda en blanco para el siguiente paciente.
- **Descuento:** en % (atajos 5/10/15/20 %) o monto fijo en CLP, con motivo opcional. Nunca supera el subtotal.
- **Finalizar y guardar:** asigna un número correlativo (N° 0001, 0002…), guarda la boleta en el Historial y ofrece descargar el PDF o copiar el resumen.
- **PDF:** comprobante A4 con datos y **logo** de la clínica (JPG o PNG; se configuran en Catálogo → *Datos para la boleta*). Muestra fecha y hora, pero **no** el N° correlativo, que queda solo para el historial y el Excel. El archivo se llama `boleta_AAAA-MM-DD_HHMM_paciente.pdf`. También se puede bajar un PDF de *cotización* sin guardar. Dice "Documento no válido como boleta tributaria (SII)".
- **Historial:** búsqueda, rango de fechas, totales, PDF/copiar por boleta y **Eliminar** (con confirmación; devuelve el stock descontado).
- **Excel:** descarga del historial filtrado con 3 hojas: *Boletas*, *Detalle* (una fila por ítem) y *Stock* (stock CSV, descontado y stock local), lista para cargar en la base de datos real.
- **Stock local:** `stock_actual` del CSV menos lo usado en boletas guardadas y en la boleta en curso. Unidades: frascos/unidades/tabletas cobradas; para `por_ml` se descuenta la fracción de envase (mL ÷ `volumen_envase_ml`). Al importar un CSV nuevo la app pregunta si reiniciar los descuentos; también hay un botón *Reiniciar descuentos*.
- **Almacenamiento:** espacio usado vs. disponible, tamaño de catálogo, historial, boleta, respaldo localStorage y caché offline. Botones para **borrar la caché offline** y **eliminar la base de datos** (eligiendo qué borrar, con respaldo Excel previo y confirmación escribiendo ELIMINAR).
- **Colores** oliva y crema.

## Actualizar la app

El Service Worker usa estrategia *cache-first*. Después de modificar cualquier archivo, **cambia `CACHE_VERSION` en `sw.js`** (por ejemplo `vetdosis-v1.0.1`) y súbelo. Los teléfonos descargarán la nueva versión la próxima vez que abran la app con internet, y verás el aviso *“Nueva versión instalada · toca para recargar”*.

## Aviso

Es una herramienta de apoyo. Las dosis dependen de los datos del CSV, y la decisión clínica final es siempre del médico veterinario.
