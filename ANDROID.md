# Android app

A thin WebView shell around the same `web/` app the browser uses, plus a native socket layer:

- `MainActivity.java` serves `assets/web` from a private `https://appassets.openpa2.local/` origin (ES modules and storage don't work from `file://`) and blocks all other URLs.
- `NativeBridge.java` exposes `window.PA2Native.post(json)`: TCP to the PA2, UDP discovery, keep-screen-on. Messages match the Node bridge (PROTOCOL.md, *Bridge messages*).

Requirements: Android 7.0 (API 24) or newer, on the same Wi-Fi network as the PA2.
Permissions: network access, Wi-Fi state, and a multicast lock (Android drops broadcast replies without it).

## Build with Gradle (Android Studio or CI)

```sh
cd android
gradle assembleRelease          # or open the folder in Android Studio
```

The build copies `../web` into the APK. Without signing variables the release build uses the debug key.
For a release key, set `PA2_KEYSTORE`, `PA2_KEYSTORE_PASSWORD`, `PA2_KEY_ALIAS` and `PA2_KEY_PASSWORD`.
The GitHub workflow `.github/workflows/android.yml` does this from repository secrets
(`PA2_KEYSTORE_B64` holds the base64 keystore) and attaches the APK to a release when you push a `v*` tag.

## Build without the Android SDK

```sh
bash tools/build-apk.sh      # → dist/openpa2-<version>.apk
```

Needs a JDK (17+), python3 with `cryptography`, curl and unzip. It downloads, once, the API 34
`android.jar` stubs, `dx` from the dex2jar release, and `aapt2` from the apktool jar
(set `APKTOOL_JAR` to use a local copy), then compiles, dexes, zip-aligns and signs with
APK Signature Scheme v2 (`tools/sign_apk_v2.py`).

A signing key is generated on first run in `tools/.cache/`. **Keep it**: Android only installs updates
signed with the same key. To switch between a key from this script and one from Gradle, uninstall the app first.
Use `PA2_KEY` / `PA2_CERT` to point at an existing PEM key and DER certificate.
