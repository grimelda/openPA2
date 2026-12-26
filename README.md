# openPA2

An open, modern control app for the **dbx DriveRack PA2** loudspeaker processor. It runs in a
browser on your laptop and as an Android app, from one shared interface.

If you appreciate this work and it saves you a gig- please consider supporting financially [via kofi](https://ko-fi.com/sillysystems)! 

![openPA2 on a laptop](docs/screenshot-browser.png)

- **Web app:** https://grimelda.github.io/openPA2/ (try it without hardware: https://grimelda.github.io/openPA2/?demo)
- **Laptop:** download [openpa2.mjs](https://grimelda.github.io/openPA2/openpa2.mjs) and run `node openpa2.mjs`; it opens the app, fully offline.
- **Android:** install the APK from Releases (Android 7.0 or newer).
- **No PA2 to hand?** Open the web app with `?demo` for a simulated unit.

## Keeping the hardware we own working

A loudspeaker processor can do its job for decades, but only if we look after it. That means servicing the
unit itself, and it also means keeping the software that controls it working. The PA2 has a small front
panel and is made to be set up from an app, so when the app stops working on current phones and laptops, a
perfectly good unit becomes hard to use. Repairing and maintaining what we already own saves money, avoids
waste and keeps shows running.

The official PA2 Control app hasn't had the upkeep that this takes (checked December 2026):

- **Long gaps between updates.** The [iPhone and iPad app](https://apps.apple.com/us/app/id817149833) had no
  update between February 2018 and September 2024. The latest version we found there, 1.1.5, is from that month.
- **Macs left behind.** macOS Catalina dropped 32-bit apps in 2019, and Harman's
  [support page](https://harman.helpjuice.com/en_US/mac-os-catalina-and-pa2-support) said it had "no plans to
  update it to 64 bit". An updated Mac app was
  [announced](https://proforums.harman.com/dbx/categories/dbx-software) in April 2023.
- **Known faults with manual workarounds.** On a fresh Windows install of 1.1.4, preset backups hang until you
  [create a missing folder by hand](https://harman.helpjuice.com/en_US/pa2-control-app-114-windows-os-%E2%80%93-preset-issue).
- **Reviews that describe the same problems.** The App Store rating is 3.1 out of 5 from 109 ratings, with reviews
  reporting a failure during a live show (2017) and lost connections (2023). The
  [Android app](https://play.google.com/store/apps/details?id=com.harman.hsp.pa2) scores better, at 4.2, but reviews
  there describe a long workaround and years without updates (2021), and an app that doesn't show up after
  installing on a Galaxy S22 (May 2026).

We think that is insufficient for equipment people rely on at live shows. openPA2 is open source and its
[protocol notes](PROTOCOL.md) are public, so anyone can fix it, adapt it to new devices and keep their PA2 in
service, whatever happens to the official app.

## What it controls

The whole signal chain, shown as a strip you tap into: inputs → graphic EQ → AutoEQ → AFS →
subharmonic synth → compressor → input delay → crossover → per-output PEQ, limiter and alignment delay.
Plus live input and output meters with output mutes, the RTA and signal generator, and the 75 presets.

| | |
|---|---|
| Graphic EQ | 31 bands, stereo or dual-mono (read from the unit), quick curves; **draw a curve across the spectrum** in one stroke, faders for fine tuning; **loudness contours** (ISO 226 at 40/60/80 phon, A, C, K, ITU-R 468) stretched to the full −12…+12 dB range without clipping, with invert, offset and a dry/wet mix; **+6 dB boost limit** (unlock with confirmation, ramped increases, relocks after 3 min) |
| AutoEQ and output PEQs | 8 bands each in their own colour, drawn as a response curve you drag directly |
| RTA overlay | when the measurement mic is connected, the analyser shows behind the GEQ, AutoEQ, PEQ, AFS and crossover graphs |
| Crossover | edit directly on the graph (drag each band's high-pass, low-pass and gain handles), one compact panel per band, graph pinned on phones; 2- or 3-way, mono sub, shown low → high. each low-pass can follow the next band's high-pass (on by default), so moving either one moves both, or be set separately; gain, polarity, response plot, master attenuator (+6 dB to −∞) and speaker protection |
| AFS | the 12 suppression filters as a graph and a table (frequency, depth, Q, fixed/live), mode, content, lift time, fixed filters, live lift, clear |
| Dynamics, delays, sub synth | all parameters |
| Presets | recall, store (all 75 slots), names; **reorder by dragging**, written to the unit by recall-and-store with one scratch slot (sound changes while it runs, so not during a show) |
| Device | rename the unit; model, firmware, hardware and output setup; a read-only list of the unit's own node settings |
| Log | every command sent and received, plus a raw command line for testing |

The original app's setup **wizard** and **AutoEQ / AFS measurement runs** aren't included yet; run those
from the PA2's front panel. Their results show up here and can be edited.

## No accidental changes

Sliders, EQ graphs and the GEQ drawing surface ignore a passing swipe or scroll. On touch, tap a control once to arm it (it lights up), then drag; it disarms when you tap elsewhere or after 6 s. With a mouse, click-drag works directly, and the scroll wheel only adjusts a control you've clicked or tabbed to. Dragging is relative: press anywhere on a slider's bar to grab it, and only your movement from there changes the value.

## Speaker protection on the crossover

The crossover decides what reaches each driver, so it's guarded:

| Safeguard | What it does |
|---|---|
| Lock | Locked by default. Unlocking asks first, and it locks again after 3 minutes without changes. |
| High-pass floors | The High band's high-pass stops at 800 Hz and the Mid band's at 60 Hz when dragged; going lower needs confirmation. Adjustable per PA2. |
| Gain ceiling | Band gains stop at +6 dB when dragged (adjustable); higher needs confirmation. |
| Ramped increases | Gain and master increases above 1 dB are stepped up 1 dB at a time, so a mistake is audible before it's at full level. Jumps over 6 dB ask first. |
| Filter warnings | Turning a High or Mid high-pass *Out*, or picking a shallow high-pass slope there, asks first. |
| Revert | Puts every crossover value back to how it was before unlocking. |
| Mute all | One tap, on the crossover screen and next to the meters. |

The **master attenuator** (+6 dB to −∞) moves all output bands together and keeps their balance. The PA2 has no master gain of its own, so the app does this by offsetting the band gains; at −∞ it mutes the outputs and unmutes them again when you bring it back up.

## Stability fixes over the official app

The official app (1.1.4) is known to drop connections, freeze on preset backups and fight you
while you move a fader. This rewrite changes the connection handling:

1. **Reconnects by itself.** If Wi-Fi blips or the unit reboots, the app retries with back-off, logs back in and restores every subscription. Changes you make meanwhile are held and sent when it's back.
2. **Detects dead links.** A 5-second keepalive (as the original) plus a 12-second silence limit catches half-open sockets after Wi-Fi roaming, instead of showing stale values.
3. **Stays on Wi-Fi (Android).** Sockets are bound to the Wi-Fi network, so a PA2 router without internet no longer makes Android route the traffic over mobile data.
4. **No flooding.** Fast fader moves are coalesced so only the newest value per parameter is sent, at a paced rate.
5. **No fader fighting.** Echoes from the unit are ignored for a moment while you move a control, then the stored value is read back.
6. **No UI freezes.** All network I/O is off the UI thread; meter traffic is batched per frame on Android.
7. **Keeps the screen on** while connected (Android), and re-checks the link as soon as the app comes back to the foreground.
8. **Clear errors.** A wrong password is reported once instead of looping; an unreachable unit says so.

## Laptop: one file, works offline

Browsers can't open the PA2's network port themselves, so a small bridge relays it. It comes as **one
file with the whole app inside**: no repository, no `npm install`, and no internet needed once you have it.

**Once:**

1. Install Node.js 18 or newer from https://nodejs.org (or `brew install node` on a Mac).
2. Download **[openpa2.mjs](https://grimelda.github.io/openPA2/openpa2.mjs)** (right-click → *Save Link As* if
   the browser shows it as text). Keep it anywhere, for example in Downloads.

**Each time:**

1. Join the PA2's Wi-Fi.
2. In Terminal (Mac) or Command Prompt (Windows), run:
   ```sh
   node ~/Downloads/openpa2.mjs        # Windows: node Downloads\openpa2.mjs
   ```
   Tip: type `node ` and drag the file onto the Terminal window to fill in its path.
3. The app opens in your browser at `http://localhost:19280`. Click **Search network**, pick your PA2, and
   connect. The default password is `administrator`.

Keep that window open while you play; Ctrl+C stops it. It also stops by itself a minute after you close the app's last tab (`--keep-running` keeps it on), and starting it again while an old copy still runs, for example after updating, replaces the old one. Either way it unsubscribes from the PA2 and hangs up cleanly first. Options: `--lan` also serves the app to tablets and
phones on the same network (see below; with it the bridge keeps running when tabs close, since iPads drop them when they sleep), `--no-open` skips opening the browser, `--port 19281` picks another port.

The hosted page at https://grimelda.github.io/openPA2/ works too while the bridge runs, but the
`localhost:19280` page is the one to bookmark for gigs: it always loads, with or without internet, and is always
the same version as the bridge. A bridge started with `--lan` also hands out the file at
`http://<laptop address>:19280/openpa2.mjs`, to copy it to another laptop without internet.

From a clone of this repository, `node bridge/pa2-bridge.mjs` does the same using the files in `web/`, and
`npm run standalone` builds `dist/openpa2.mjs`. If you host `web/` somewhere else, start the bridge with
`--allow-origin https://your.host` so that page may use it.

## USB

The PA2's USB port can't control the unit: dbx made it for firmware updates only, and on our unit it stayed silent to every command. Connect by network cable or Wi-Fi. If Chrome or Edge was ever allowed to see the PA2 over USB, the connect screen says so when it's plugged in.

## iPad or iPhone (Safari)

Safari can't talk to the PA2 directly either, so the bridge runs on a Mac (or any laptop) on the same
network and the iPad opens the page the bridge serves. Use that page, not the GitHub one: the hosted page
is https and the bridge is plain http, and Safari blocks that mix.

1. Put the Mac, the iPad and the PA2 on the same Wi-Fi. A router just for the PA2, without internet, is the
   most reliable.
2. On the Mac, run the bridge with `--lan`:
   ```sh
   node ~/Downloads/openpa2.mjs --lan
   ```
   It prints the address to open, for example `http://192.168.1.20:19280` and `http://Your-Mac.local:19280`.
3. The first time, macOS asks whether **node** may accept incoming network connections: click **Allow**.
   If you missed it, go to System Settings → Network → Firewall → Options and set node to *Allow incoming
   connections*.
4. On the iPad, open that address in Safari. Type `http://` in front, since Safari otherwise tries https.
5. Tap **Search network**, pick the PA2, and connect.

Keep the Mac awake while you play (System Settings → Lock Screen, or run `caffeinate -d` in a second Terminal
window). In Safari, Share → *Add to Home Screen* gives the app its own icon. If the iPad can't load the page,
check that both devices are on the same network and that the firewall allows node; some guest or venue Wi-Fi
networks block devices from reaching each other.

## Android

Install `openpa2-<version>.apk` from Releases. It is the same web interface in a WebView, with
native sockets underneath. See [ANDROID.md](ANDROID.md) for building it yourself, with or without the Android SDK.

## Development

```sh
npm run sim       # simulated PA2 on TCP/UDP 19272 (add --drop-every 30 to test reconnects)
npm start         # bridge + web app on :19280
npm test          # end-to-end client test against the simulator
npm run apk       # build the APK without the Android SDK
```

| Path | |
|---|---|
| `web/` | the app: plain ES modules, no build step |
| `web/js/codec.js` | line protocol: tokenising, paths, value formats |
| `web/js/catalog.js` | every processing object and parameter, with ranges |
| `web/js/client.js` | session: login, subscriptions, write coalescing, keepalive, reconnect |
| `web/js/transports.js` | WebSocket bridge, Android native, in-browser demo |
| `bridge/` | Node bridge: static server + WebSocket ↔ TCP + UDP discovery |
| `tools/build-standalone.mjs` | builds `openpa2.mjs`, the bridge with `web/` embedded (published with the web app) |
| `sim/` | simulated PA2 |
| `android/` | WebView shell and native socket layer (Gradle project) |
| `tools/` | SDK-free APK build and v2 signer |
| [PROTOCOL.md](PROTOCOL.md) | the protocol, with what's confirmed and what isn't |

## How this was made

The protocol was recovered from the official Android app (DriveRack PA2 Control 1.1.4) using the REA
reverse-engineering toolkit's apktool and Ghidra workflow, and cross-checked against the
MIT-licensed [`dbxdriverack`](https://pypi.org/project/dbxdriverack/) library. No code, artwork or
assets from the official app are included; the interface is new. A few details, mostly preset
recall arguments and 2-way crossover band mapping, are marked unconfirmed in PROTOCOL.md until
tested on hardware.

## Legal

dbx and DriveRack are trademarks of Harman International Industries. This project is not affiliated
with or endorsed by Harman or dbx. Reverse engineering was done for interoperability. Use at your own
risk: this software sends commands to a processor that drives loudspeakers; keep levels safe while testing.

Licensed under the MIT License. Fonts: Barlow and Barlow Condensed, SIL Open Font License (`web/fonts/OFL.txt`).
