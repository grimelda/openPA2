# Android app

A thin WebView shell around the same `web/` app the browser uses, plus a native socket layer:

- `MainActivity.java` serves `assets/web` from a private `https://appassets.openpa2.local/` origin (ES modules and storage don't work from `file://`) and blocks all other URLs.
- `NativeBridge.java` exposes `window.PA2Native.post(json)`: TCP to the PA2, UDP discovery, keep-screen-on. Messages match the Node bridge (PROTOCOL.md, *Bridge messages*).

Requirements: Android 7.0 (API 24) or newer, on the same Wi-Fi network as the PA2.
The Wi-Fi network needs no internet: the app asks Android to keep Wi-Fi up while it is open. If Android itself asks
whether to stay connected to a network without internet, say yes.
Discovery broadcasts first; if nothing answers it asks each address in the subnet over UDP (`Discovery.java`).
Permissions: network access, network and Wi-Fi state, and a multicast lock (Android drops broadcast replies without it).

## Build with Gradle (Android Studio or CI)

```sh
cd android
gradle assembleRelease          # or open the folder in Android Studio
```

The build copies `../web` into the APK.

### Signing

By default both builders sign with `android/signing/ci-debug.keystore` (password `android`). It is
deliberately public, like Android's own debug key: it only makes every build carry the same signature,
so a newer APK installs over an older one. It proves nothing about who built the APK.
For a release key, set `PA2_KEYSTORE`, `PA2_KEYSTORE_PASSWORD`, `PA2_KEY_ALIAS` and `PA2_KEY_PASSWORD`.
The GitHub workflow `.github/workflows/android.yml` does this from repository secrets
(`PA2_KEYSTORE_B64` holds the base64 keystore). Every push builds an APK artifact. To publish a release, push a `v*` tag, or run the *Android APK* workflow from the Actions tab and type a version (e.g. `0.2.0`); it creates the tag and the release with the APK attached.

## Build without the Android SDK

```sh
bash tools/build-apk.sh      # → dist/openpa2-<version>.apk
```

Needs a JDK (17+), python3 with `cryptography`, curl and unzip. It downloads, once, the API 34
`android.jar` stubs, `dx` from the dex2jar release, and `aapt2` from the apktool jar
(set `APKTOOL_JAR` to use a local copy), then compiles, dexes, zip-aligns and signs with
APK Signature Scheme v2 (`tools/sign_apk_v2.py`).

It signs with the same public build key as Gradle, so APKs from either builder update each other.
Use `PA2_KEY` / `PA2_CERT` to sign with your own PEM key and DER certificate instead. Switching keys
means uninstalling the app once.
