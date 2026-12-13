#!/usr/bin/env bash
# Construye el APK firmado de dsibma a partir de la app web (Capacitor).
# Lo ejecuta GitHub Actions (.github/workflows/android.yml).
# Secretos necesarios: KEYSTORE_BASE64, KEYSTORE_PASSWORD, KEY_ALIAS
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/android-build"
WORK="$BUILD/work"
OUT="$BUILD/out"
rm -rf "$WORK" "$OUT"
mkdir -p "$WORK/www" "$OUT"

# 1. Versión desde app.js → versionName y versionCode (1.2.3 → 10203)
VERSION="$(grep -oP "APP_VERSION = '\K[0-9]+\.[0-9]+\.[0-9]+" "$ROOT/app.js")"
IFS=. read -r MA MI PA <<< "$VERSION"
CODE=$((MA * 10000 + MI * 100 + PA))
echo "Versión $VERSION (versionCode $CODE)"
echo "$VERSION" > "$OUT/VERSION"

# 2. Archivos web (sin service worker: dentro del APK no se usa)
cp "$ROOT"/index.html "$ROOT"/app.js "$ROOT"/docs.js "$ROOT"/styles.css "$ROOT"/manifest.json "$WORK/www/"
cp -r "$ROOT/icons" "$WORK/www/icons"

# 3. Proyecto Capacitor
cp "$BUILD/package.json" "$BUILD/capacitor.config.json" "$WORK/"
cp -r "$BUILD/assets" "$WORK/assets"
cd "$WORK"
npm install --no-audit --no-fund
npx cap add android
npx capacitor-assets generate --android \
  --iconBackgroundColor '#4f5e35' --iconBackgroundColorDark '#4f5e35' \
  --splashBackgroundColor '#1f2a1b' --splashBackgroundColorDark '#0e130c'
npx cap sync android

GRADLE="android/app/build.gradle"
sed -i -E "s/versionCode [0-9]+/versionCode $CODE/; s/versionName \"[^\"]*\"/versionName \"$VERSION\"/" "$GRADLE"
grep -E "applicationId|versionCode|versionName" "$GRADLE"

# 4. Compilar
cd android
chmod +x gradlew
./gradlew --no-daemon assembleRelease

# 5. Firmar (siempre con la MISMA llave, para que las actualizaciones se instalen encima)
UNSIGNED="app/build/outputs/apk/release/app-release-unsigned.apk"
if [ -z "${KEYSTORE_BASE64:-}" ]; then
  echo "::error::Falta el secreto KEYSTORE_BASE64 (llave de firma). No se genera APK sin firmar."
  exit 1
fi
echo "$KEYSTORE_BASE64" | base64 -d > "$WORK/release.jks"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
BT="$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)"
echo "build-tools: $BT"
"$BT/zipalign" -f -p 4 "$UNSIGNED" "$WORK/aligned.apk"
"$BT/apksigner" sign --ks "$WORK/release.jks" --ks-key-alias "${KEY_ALIAS:-dsibma}" \
  --ks-pass env:KEYSTORE_PASSWORD --key-pass env:KEYSTORE_PASSWORD \
  --out "$OUT/dsibma-$VERSION.apk" "$WORK/aligned.apk"
"$BT/apksigner" verify --print-certs "$OUT/dsibma-$VERSION.apk" | head -3
rm -f "$WORK/release.jks"
ls -la "$OUT"
