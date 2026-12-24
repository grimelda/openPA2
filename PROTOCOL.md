# DriveRack PA2 network protocol

This is the control protocol spoken by the dbx DriveRack PA2 on its Ethernet port, as used by the
official *DriveRack openPA2* app 1.1.4. It is the single reference for this project's codec
(`web/js/codec.js`), parameter catalog (`web/js/catalog.js`) and simulator (`web/js/sim-core.js`).

Each statement is marked with where it comes from:

- **[bin]** read from the official Android app (`libPA2Control_arm64-v8a.so`, decompiled with Ghidra; QML extracted from its Qt resources)
- **[ref]** agrees with the independent, MIT-licensed [`dbxdriverack`](https://pypi.org/project/dbxdriverack/) Python library, which was tested on PA2 firmware 1.2.0.1
- **[inf]** inferred, not yet confirmed on hardware. Please report what your unit does (see *Verifying on hardware*).

## Transport

| | |
|---|---|
| Control | TCP port **19272** **[bin]** (`0x4B48` passed to `QTcpSocket::connectToHost`) |
| Discovery | UDP broadcast to port **19272** **[bin]** |
| USB | Not a control port. CDC serial "PA2 USB Device", VID `0x1210` PID `0x0603`, for dbx's firmware updater only. Tested 2026-12-21 from Chrome (Web Serial): silent to Enter, login and `get` with LF, CR LF and CR, DTR/RTS raised |
| Preset files | FTP port 21, used only for copying presets to/from the app's file store **[bin]** |
| Framing | One ASCII command per line, terminated by `\n` **[ref]** |
| Connect timeout used by the app | 5 s **[bin]** |

## Session

```
PA2 → HiQnet Console
app → connect administrator "administrator"
PA2 → connect logged in as administrator          (or: error could not connect as administrator)
```

The password is the unit's admin password; the factory default is `administrator` **[bin][ref]**.
The official app quotes it **[bin]**.

The app's `RemoteConnectionWatchDog` polls `get "\\Node\SV\DeviceName"` every 5 s once logged in **[bin]**.
This project does the same and treats 12 s of silence as a dead link.

## Commands

| Command | Reply | Notes |
|---|---|---|
| `get "<path>"` | `get "<path>" "<value>"` | read once |
| `asyncget "<path>"` | as `get` | **[bin]** handled by the app; not used here |
| `set "<path>" <value>` | none, plus `subr` to subscribers | value quoted when it contains a space |
| `sub "<path>"` | `subr "<path>" "<value>"` now and on every change | |
| `unsub "<path>"` | `unsubr …` **[bin]** | |
| `ls "<path>"` | `ls "<path>"`, then `<name> <value>` lines, then `endls` | `lc` / `endlc` also exist **[bin]** |
| `error …` | | any failure |

The verbs recognised by the app's receive loop are `get`, `set`, `setr`, `sub`, `subr`, `asyncget`, `unsubr`, `ls`, `endls`, `lc`, `endlc` **[bin]**.

### Percent addressing

Appending `\%` to a path reads or writes the value as 0–100 % of its range, e.g.
`set "\\Preset\Crossover\SV\Band_1_HPFrequency\%" 0` **[ref]**. The official sliders work this way
(they send `set <path>% <float>` from a throttle timer) **[bin]**. This project sends engineering values instead
(see formats below), which the device also accepts **[ref]**.

## Paths

Paths are built exactly as `TCPAdaptor::SendRequest` does **[bin]**:

| Processing object | Path |
|---|---|
| `NPO` (node) | `\\` + SV name, e.g. `\\Node\SV\DeviceName` |
| `Presets` | `\\Storage\Presets\SV\<name>` |
| `Crossover` + `NumBands`/`MonoSub` | `\\Preset\Crossover\AT\<name>` |
| anything else | `\\Preset\<PO>\SV\<SV>` |

Paths are always sent in double quotes; several contain spaces (`Back Line Delay`, `31.5 Hz`).

### Device and node

| Path | Value |
|---|---|
| `\\Node\AT\Class_Name` | `dbxDriveRackPA2` **[bin][ref]** |
| `\\Node\AT\Instance_Name`, `\\Node\SV\DeviceName` | unit name; the app renames the unit with `set` on `DeviceName` **[inf]** |
| `\\Node\AT\Software_Version` | firmware, e.g. `1.2.0.1` |
| `\\Node\SV\HardwareVersion` | |
| `\\Node\Settings\SV\PresetIsModified` | edited flag **[bin]**, exact values **[inf]** |
| `\\Node\Config\SV\Command`, `\\Node\Config\SV\Result` | wizard/reconfiguration channel; JSON-RPC-like payloads **[bin]**, not used here |

### Processing objects and state variables

| PO | SVs | Range / values |
|---|---|---|
| `StereoGEQ` (or `LeftGEQ` + `RightGEQ` in dual-mono setups) | `GraphicEQ` On/Off, `QuickCurve` Flat/MyBand/Speech/PerformanceVenue/DJ/Manual, 31 bands named `20 Hz` … `20.0 kHz` | bands ±12 dB **[ref]** |
| `RoomEQ` (AutoEQ) | `ParametricEQ` On/Off, `Flatten` Flat/Manual/AutoEQ, `Band_1..8_{Type,Frequency,Q,Slope,Gain}` | Type Bell / Low Shelf / High Shelf, Q 0.1–16, slope 3–15, gain ±20 dB |
| `Afs` | `AFS`, `FilterMode` Live/Fixed, `ContentMode` Speech/Music/Speech Music, `MaxFixedFilters` 0–12, `LiftTime` 5–3600 s, `LiveLiftEnable`, `ClearLive`, `ClearAll`, and the 12 notch filters `Band_1..12_{Frequency,Gain,Q}` **[bin]** | clear = `set … 1` **[inf]**. The highest-numbered `MaxFixedFilters` filters are the fixed ones (Band_12 downwards) **[bin]**. `Sensitivity` and `VirtualHighPass` exist in the app's source but are commented out of its UI **[bin]**. openPA2 also writes `Band_N_{Frequency,Gain,Q}` to place notches by hand; on a real unit (2026-12-21) `Frequency` and `Q` writes are kept but a plain `Gain` write (`-6.5`) reads back `-` (unused), so the notch stays off. Unused filters read `-` for all three. A second test with AFS on gave the same result: AFS depths appear to be set only by the unit's own feedback detection. Notches are placed by the PA2's own AFS wizard, which runs on the unit **[bin]** (official app 1.1.4): write `StartAFS` to `\\Node\Wizard\SV\WizardState` and follow that SV through `AFSConnectMic`, `AFSGatesOff`, `GainDown`, `PromptDefaultFilters`, `SetFilters`, `SetType`, `GainUp`, `GainStop`, `PromptAFSDone`, `GainPerformance`, `AFSResult`, `AFSComplete`; advance with `Next` / `Previous` / `Exit` written to `\\Node\Wizard\SV\WizardEvent`, answer Yes/No prompts via `\\Node\Wizard\SV\WizardChoice`; `SetFilters` edits `MaxFixedFilters` and `SetType` edits `ContentMode` directly. The exact state order is the unit's; the demo's is a guess **[inf]**. openPA2 also has a manual ring-out (`MaxFixedFilters` 12 + `FilterMode` Fixed, then lowered and back to Live) as a fallback. The official app's AFS screen only shows the filters; it never writes `Band_N_*` **[bin]**. When AFS places a filter the unit pushes unsolicited `set` lines (not `setr`): `Gain` (`-6.0dB`), then `Frequency`, then `Q` **[hw]**. openPA2's "Place a notch" feeds AFS a steady sine at the target (Fixed mode, Speech content), waits for that push, then rewrites the caught filter's `Frequency` and `Q` to the target **[inf]**, unverified on hardware |
| `SubharmonicSynth` | `SubharmonicSynth`, `Subharmonics`, `Synthesis Level 24-36Hz`, `Synthesis Level 36-56Hz` | 0–100 % |
| `Compressor` | `Compressor`, `Threshold` −60–0 dB, `Gain` ±20 dB, `Ratio` 1–40 or `Inf` (`4.0:1`), `OverEasy` Off/1–10 | |
| `Back Line Delay` | `Delay`, `Amount` 0–100 ms | written in **seconds** (`0.0120`) **[ref]** |
| `Crossover` | `Band_1/2/3` or `MonoSub` + `_HPType`, `_LPType` (`BW 6`…`BW 48`, `LR 12`…`LR 48`), `_HPFrequency`, `_LPFrequency` (Hz or `Out`), `_Gain` −60–20 dB, `_Polarity` Normal/Inverted | High = Band_1, Mid = Band_2, Low = Band_3 (MonoSub when the sub is mono) **[ref]**; mapping for 2-way setups **[inf]** |
| `High/Mid/Low Outputs PEQ` | as RoomEQ, `Flatten` Flat/Restore | |
| `High/Mid/Low Outputs Limiter` | `Limiter`, `Threshold` −60–0 dB, `OverEasy` | |
| `High/Mid/Low Outputs Delay` | `Delay`, `Amount` 0–10 ms (seconds on the wire) | |
| `OutputGains` | `{High,Mid,Low}{Left,Right}OutputMute` On/Off | **[bin][ref]** |
| `InputMeters` | `Channel_1_Level`, `Channel_2_Level` | dB, −120…0 **[bin]** (meter scale in the app's QML) |
| `OutputMeters` | `Channel_1..6_Level` | dB, −120…0 |
| `RTA` | `Rate` Slow/Fast, `Gain` 0–40 dB offset, `AllMeters` | `AllMeters` = 31 space-separated band levels **[bin]**, drawn by the app on a +10 … −50 dB scale **[bin]**; units of the raw values **[inf]** |
| `SignalGenerator` | `Signal Generator` Off/Pink/White, `Signal Amplitude` −60–0 dB | |
| Limiter/AGC meters | `GainReductionMeter` | **[bin]** |

Topology is read with `ls "\\Preset\Crossover\AT"` (`NumBands`, `MonoSub`) and `ls "\\Preset"`
(a `LeftGEQ` child means dual-mono GEQ) **[ref]**.

### Value formats

The unit replies with formatted strings, which `codec.js` parses: `-3.5dB`, `1.25kHz`, `120.0Hz`, `4.0:1`, `Inf:1`,
`On`/`Off`, `12.00ms` or seconds, `50%`. Writes use plain numbers: frequencies with two decimals, gains and
Q with one, delays in seconds with four **[ref]**.

### Presets

The unit holds 75 presets, all writable: slot 1 is not read-only (reported by a PA2 owner). The QML's
`currentIdDevicePresets > 74` guard is a range check on a 0-based index, not a lock on slot 1.

There is no command to move or copy a preset. openPA2 reorders presets by recalling one and storing it in
another slot, round each cycle of moves, using one spare slot as scratch (`web/js/preset-order.js`).
Each step is confirmed by reading `CurrentPreset` and the target's `Name_<n>` back **[inf]**.

| Action | Command |
|---|---|
| Name | `get "\\Storage\Presets\SV\Name_<n>"` **[bin]** |
| Recall | `set "\\Storage\Presets\SV\Recall" <n>` **[bin]** (SV and verb), argument format **[inf]** |
| Store | `set "\\Storage\Presets\SV\Name_<n>" "<name>"` then `set "\\Storage\Presets\SV\Store" <n>` **[bin]** order, **[inf]** argument |
| Current | `\\Storage\Presets\SV\CurrentPreset` **[inf]** |

### Discovery

The app broadcasts, every 2 s while its device list is open **[bin]**:

```
get \\Node\AT\Class_Name
get \\Node\AT\Instance_Name
get \\Node\AT\Software_Version
```

Each PA2 answers by unicast with `get "\\Node\AT\…" "<value>"`; the app keeps answers whose
class name is `dbxDriveRackPA2` **[bin]**.

## Bridge messages

Browsers cannot open TCP or UDP sockets, so the web app talks JSON to a socket provider: the
Node bridge (WebSocket at `/ws`) or the Android shell (`window.PA2Native.post(json)` /
`window.PA2NativeEmit(json)`). Both implement:

| App → provider | Provider → app |
|---|---|
| `{t:"connect", host, port}` | `{t:"open"}` |
| `{t:"send", line}` | `{t:"line", line}` or `{t:"lines", lines:[…]}` |
| `{t:"close"}` | `{t:"closed", reason}` |
| `{t:"discover", host?}` | `{t:"device", ip, model?, name?, version?}` … `{t:"discoverDone"}`. Android also takes the last used `host` and adds `addresses` (`["192.168.1.23/24"]`), `vpn` and `error?` to `discoverDone` |
| (Android only) | `{t:"network"}` when Wi-Fi becomes available |

## Security notes

- The admin password travels in clear text and the protocol has no encryption, like the original app. Keep the PA2 on a private network, as dbx's manual advises.
- The official app contains a fixed FTP login for the unit's preset store. This project does not use it.

## Verifying on hardware

Open **Log** in the app. It shows every line sent and received (except meter traffic) and lets you send raw commands.
Copy the log into an issue if a control doesn't behave, together with your firmware version.

If the front panel stops responding after the app disconnects, `tools/pa2-hangup-test.mjs` hangs up in each
of four ways (`clean`, `abrupt`, `reset`, `vanish`) so you can tell which one the unit can't handle.
The app now unsubscribes everything and closes gently on Disconnect.
