#!/usr/bin/env bash
# Build the Android APK without Android Studio or the Android SDK.
# Needs: JDK 17+, python3 with `cryptography`, curl, unzip.
# Fetches once into tools/.cache: android.jar (API 34, from github.com/Sable/android-platforms),
# dx (from the dex2jar release on GitHub) and aapt2 (bundled inside apktool.jar).
# The regular Gradle project in android/ builds the same app if you have the SDK.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/tools/.cache"; OUT="$ROOT/dist"; BUILD="$ROOT/android/build-nosdk"
APP="$ROOT/android/app/src/main"
GRADLE="$ROOT/android/app/build.gradle"
VERSION="$(sed -n 's/.*versionName *"\(.*\)".*/\1/p' "$GRADLE" | head -1)"
VCODE="$(sed -n 's/.*versionCode *\([0-9]*\).*/\1/p' "$GRADLE" | head -1)"
mkdir -p "$CACHE" "$OUT"; rm -rf "$BUILD"; mkdir -p "$BUILD"/{classes,res,apk/assets}

[ -f "$CACHE/android.jar" ] || curl -fsSL -o "$CACHE/android.jar" https://raw.githubusercontent.com/Sable/android-platforms/master/android-34/android.jar
if [ ! -f "$CACHE/dx.jar" ]; then
  curl -fsSL -o "$CACHE/d2j.zip" https://github.com/pxb1988/dex2jar/releases/download/v2.4/dex-tools-v2.4.zip
  unzip -p "$CACHE/d2j.zip" 'dex-tools-v2.4/lib/dx-30.0.2.jar' > "$CACHE/dx.jar"
fi
if [ ! -x "$CACHE/aapt2" ]; then
  APKTOOL="${APKTOOL_JAR:-$CACHE/apktool.jar}"
  [ -f "$APKTOOL" ] || curl -fsSL -o "$APKTOOL" https://github.com/iBotPeaches/Apktool/releases/download/v2.9.3/apktool_2.9.3.jar
  case "$(uname -s)" in Darwin) P=prebuilt/macosx/aapt2_64;; *) P=prebuilt/linux/aapt2_64;; esac
  unzip -p "$APKTOOL" "$P" > "$CACHE/aapt2"; chmod +x "$CACHE/aapt2"
fi

echo "› compiling resources"
"$CACHE/aapt2" compile --dir "$APP/res" -o "$BUILD/res.zip"
# The source manifest is Gradle-style (no package/uses-sdk); add them for a standalone link.
sed 's#<manifest xmlns:android="http://schemas.android.com/apk/res/android">#<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="org.openpa2">#' \
  "$APP/AndroidManifest.xml" > "$BUILD/AndroidManifest.xml"
"$CACHE/aapt2" link -o "$BUILD/base.apk" -I "$CACHE/android.jar" --manifest "$BUILD/AndroidManifest.xml" \
  --min-sdk-version 24 --target-sdk-version 34 --version-name "$VERSION" --version-code "$VCODE" "$BUILD/res.zip"

echo "› compiling Java"
javac -nowarn -source 8 -target 8 -bootclasspath "$CACHE/android.jar" -d "$BUILD/classes" \
  $(find "$APP/java" -name '*.java') 2>&1 | grep -v 'bootstrap classpath\|source value 8\|target value 8\|To suppress warnings\|^warning: \[options\]\|^[0-9] warning' || true
java -jar "$CACHE/dx.jar" --dex --min-sdk-version=24 --output="$BUILD/apk/classes.dex" "$BUILD/classes"

echo "› bundling web app"
cp -r "$ROOT/web" "$BUILD/apk/assets/web"
rm -f "$BUILD/apk/assets/web/sw.js"
(cd "$BUILD/apk" && cp ../base.apk ../unsigned.apk && zip -qr ../unsigned.apk classes.dex assets)

echo "› signing"
if [ -n "${PA2_KEY:-}" ]; then
  python3 "$ROOT/tools/sign_apk_v2.py" "$BUILD/unsigned.apk" "$OUT/openpa2-$VERSION.apk" --key "$PA2_KEY" --cert "$PA2_CERT"
else
  # Same public build key as the Gradle build, so APKs from either builder update each other.
  python3 "$ROOT/tools/sign_apk_v2.py" "$BUILD/unsigned.apk" "$OUT/openpa2-$VERSION.apk" \
    --keystore "$ROOT/android/signing/ci-debug.keystore" --storepass android
fi
echo "✓ $OUT/openpa2-$VERSION.apk"
