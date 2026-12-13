# VetDosis Offline 🐾

App móvil (PWA) **100% offline** para clínica veterinaria a domicilio:

1. **Calculadora de dosis** para perros y gatos (mL, gotas, tabletas, mg y dosis fija), con resultado exacto y redondeado práctico.
2. **Boleta / cotización temporal**, con las reglas de cobro `por_ml`, `por_frasco` y `por_unidad` en pesos chilenos (CLP).

Sin dependencias externas, sin build y sin servidor. El catálogo se importa desde un `.csv` y queda guardado en el teléfono (IndexedDB, con respaldo en localStorage).

## Archivos

```
index.html        Interfaz (3 pestañas)
styles.css        Estilos mobile-first, tema claro/oscuro
app.js            Lógica: CSV, cálculo clínico, cobro, boleta y persistencia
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

## Actualizar la app

El Service Worker usa estrategia *cache-first*. Después de modificar cualquier archivo, **cambia `CACHE_VERSION` en `sw.js`** (por ejemplo `vetdosis-v1.0.1`) y súbelo. Los teléfonos descargarán la nueva versión la próxima vez que abran la app con internet, y verás el aviso *“Nueva versión instalada · toca para recargar”*.

## Aviso

Es una herramienta de apoyo. Las dosis dependen de los datos del CSV, y la decisión clínica final es siempre del médico veterinario.
