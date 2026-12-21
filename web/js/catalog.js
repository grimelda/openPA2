// Parameter catalog for the DriveRack PA2.
// Processing-object (PO) and state-variable (SV) names come from the QML and C++ of
// DriveRack PA2 Control 1.1.4 (see PROTOCOL.md). Ranges are the app's slider ranges.
import { sv, at, node, storage } from './codec.js';

const onoff = (path, label) => ({ kind: 'bool', path, label });
const num = (path, label, unit, min, max, opts = {}) => ({ kind: 'num', path, label, unit, min, max, ...opts });
const pick = (path, label, options) => ({ kind: 'enum', path, label, options });
const action = (path, label, value = '1') => ({ kind: 'action', path, label, value });
const meter = (path, label) => ({ kind: 'meter', path, label, unit: 'db', min: -120, max: 0 });

export const GEQ_BANDS = ['20 Hz', '25 Hz', '31.5 Hz', '40 Hz', '50 Hz', '63 Hz', '80 Hz', '100 Hz', '125 Hz', '160 Hz', '200 Hz',
  '250 Hz', '315 Hz', '400 Hz', '500 Hz', '630 Hz', '800 Hz', '1.0 kHz', '1.25 kHz', '1.6 kHz', '2.0 kHz', '2.5 kHz', '3.15 kHz',
  '4.0 kHz', '5.0 kHz', '6.3 kHz', '8.0 kHz', '10.0 kHz', '12.5 kHz', '16.0 kHz', '20.0 kHz'];
export const GEQ_HZ = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000,
  2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];

export const XO_TYPES = ['BW 6', 'BW 12', 'BW 18', 'BW 24', 'BW 30', 'BW 36', 'BW 42', 'BW 48', 'LR 12', 'LR 24', 'LR 36', 'LR 48'];
export const PEQ_TYPES = ['Bell', 'Low Shelf', 'High Shelf'];

function peqBands(po, n = 8) {
  const bands = [];
  for (let i = 1; i <= n; i++) {
    bands.push({
      n: i,
      type: pick(sv(po, `Band_${i}_Type`), 'Type', PEQ_TYPES),
      freq: num(sv(po, `Band_${i}_Frequency`), 'Frequency', 'hz', 20, 20000, { log: true }),
      q: num(sv(po, `Band_${i}_Q`), 'Q', 'q', 0.1, 16, { log: true }),
      slope: num(sv(po, `Band_${i}_Slope`), 'Slope', 'slope', 3, 15, { step: 0.5 }),
      gain: num(sv(po, `Band_${i}_Gain`), 'Gain', 'db', -20, 20, { step: 0.5, center: 0 }),
    });
  }
  return bands;
}

export const DEVICE = {
  model: node('Node\\AT\\Class_Name'),
  name: node('Node\\AT\\Instance_Name'),
  version: node('Node\\AT\\Software_Version'),
  deviceName: node('Node\\SV\\DeviceName'),
  hwVersion: node('Node\\SV\\HardwareVersion'),
  presetModified: node('Node\\Settings\\SV\\PresetIsModified'),
  currentPreset: storage('CurrentPreset'),
  // Output configuration chosen in the setup wizard, e.g. "Stereo 3-Way with Mono Sub" [bin]
  outputFormat: node('Node\\SetupWizardCurrentChoices\\SV\\WizardPaOutputFormat'),
};

/** PresetIsModified as a boolean. The unit's exact wording is unconfirmed; "Unchanged" must not count. */
export const isPresetModified = (v) => !/^\s*(un|not|no\b|0|false|off)/i.test(v || '') && /chang|modif|^\s*1\s*$|true|yes|^\s*on\s*$/i.test(v || '');

export const CROSSOVER_AT = { numBands: at('Crossover', 'NumBands'), monoSub: at('Crossover', 'MonoSub') };

export const BANDS = ['High', 'Mid', 'Low'];

function geq(po) {
  return {
    enable: onoff(sv(po, 'GraphicEQ'), 'Graphic EQ'),
    curve: pick(sv(po, 'QuickCurve'), 'Quick curve', ['Flat', 'MyBand', 'Speech', 'PerformanceVenue', 'DJ', 'Manual']),
    bands: GEQ_BANDS.map((b, i) => num(sv(po, b), b, 'db', -12, 12, { step: 0.5, center: 0, hz: GEQ_HZ[i] })),
  };
}

export const MODULES = {
  geq: { title: 'Graphic EQ', stereo: geq('StereoGEQ'), left: geq('LeftGEQ'), right: geq('RightGEQ') },
  autoeq: {
    title: 'AutoEQ',
    enable: onoff(sv('RoomEQ', 'ParametricEQ'), 'AutoEQ'),
    mode: pick(sv('RoomEQ', 'Flatten'), 'Response', ['Flat', 'Manual', 'AutoEQ']),
    bands: peqBands('RoomEQ'),
  },
  afs: {
    title: 'Feedback suppression',
    enable: onoff(sv('Afs', 'AFS'), 'AFS'),
    mode: pick(sv('Afs', 'FilterMode'), 'Mode', ['Live', 'Fixed']),
    content: pick(sv('Afs', 'ContentMode'), 'Content', ['Speech', 'Music', 'Speech Music']),
    fixed: num(sv('Afs', 'MaxFixedFilters'), 'Fixed filters', 'int', 0, 12, { step: 1 }),
    liftEnable: onoff(sv('Afs', 'LiveLiftEnable'), 'Live lift'),
    liftTime: num(sv('Afs', 'LiftTime'), 'Lift time', 's', 5, 3600, { log: true, step: 1 }),
    // 12 notch filters set by AFS; read-only here. The highest-numbered MaxFixedFilters of them are
    // the fixed ones (the original app marks Band_12 downwards as FIXED), the rest are live.
    filters: Array.from({ length: 12 }, (_, i) => ({
      n: i + 1,
      freq: num(sv('Afs', `Band_${i + 1}_Frequency`), 'Frequency', 'hz', 20, 20000, { log: true }),
      gain: num(sv('Afs', `Band_${i + 1}_Gain`), 'Depth', 'db', -80, 0),
      q: num(sv('Afs', `Band_${i + 1}_Q`), 'Q', 'q', 0.1, 128, { log: true }),
    })),
    clearLive: action(sv('Afs', 'ClearLive'), 'Clear live filters'),
    clearAll: action(sv('Afs', 'ClearAll'), 'Clear all filters'),
  },
  sub: {
    title: 'Subharmonic synth',
    enable: onoff(sv('SubharmonicSynth', 'SubharmonicSynth'), 'Subharmonic'),
    amount: num(sv('SubharmonicSynth', 'Subharmonics'), 'Subharmonics', 'pct', 0, 100, { step: 1 }),
    lows: num(sv('SubharmonicSynth', 'Synthesis Level 24-36Hz'), '24–36 Hz', 'pct', 0, 100, { step: 1 }),
    highs: num(sv('SubharmonicSynth', 'Synthesis Level 36-56Hz'), '36–56 Hz', 'pct', 0, 100, { step: 1 }),
  },
  comp: {
    title: 'Compressor',
    enable: onoff(sv('Compressor', 'Compressor'), 'Compressor'),
    threshold: num(sv('Compressor', 'Threshold'), 'Threshold', 'db', -60, 0, { step: 0.5 }),
    gain: num(sv('Compressor', 'Gain'), 'Gain', 'db', -20, 20, { step: 0.5, center: 0 }),
    ratio: num(sv('Compressor', 'Ratio'), 'Ratio', 'ratio', 1, 40, { log: true, step: 0.1 }),
    overeasy: num(sv('Compressor', 'OverEasy'), 'OverEasy', 'overeasy', 0, 10, { step: 1 }),
  },
  indelay: {
    title: 'Input delay',
    enable: onoff(sv('Back Line Delay', 'Delay'), 'Delay'),
    amount: num(sv('Back Line Delay', 'Amount'), 'Time', 'ms', 0, 100, { step: 0.02 }),
  },
  xover: {
    title: 'Crossover',
    band: (b) => ({
      hpType: pick(sv('Crossover', `${b}_HPType`), 'HP type', XO_TYPES),
      hpFreq: num(sv('Crossover', `${b}_HPFrequency`), 'HP', 'hz', 16, 20000, { log: true, out: 'low' }),
      lpType: pick(sv('Crossover', `${b}_LPType`), 'LP type', XO_TYPES),
      lpFreq: num(sv('Crossover', `${b}_LPFrequency`), 'LP', 'hz', 16, 20000, { log: true, out: 'high' }),
      gain: num(sv('Crossover', `${b}_Gain`), 'Gain', 'db', -60, 20, { step: 0.5, center: 0 }),
      polarity: pick(sv('Crossover', `${b}_Polarity`), 'Polarity', ['Normal', 'Inverted']),
    }),
  },
  outputs: Object.fromEntries(BANDS.map((b) => [b, {
    peq: {
      enable: onoff(sv(`${b} Outputs PEQ`, 'ParametricEQ'), 'PEQ'),
      flatten: pick(sv(`${b} Outputs PEQ`, 'Flatten'), 'Flatten', ['Flat', 'Restore']),
      bands: peqBands(`${b} Outputs PEQ`),
    },
    lim: {
      enable: onoff(sv(`${b} Outputs Limiter`, 'Limiter'), 'Limiter'),
      threshold: num(sv(`${b} Outputs Limiter`, 'Threshold'), 'Threshold', 'db', -60, 0, { step: 0.5 }),
      overeasy: num(sv(`${b} Outputs Limiter`, 'OverEasy'), 'OverEasy', 'overeasy', 0, 10, { step: 1 }),
    },
    delay: {
      enable: onoff(sv(`${b} Outputs Delay`, 'Delay'), 'Delay'),
      amount: num(sv(`${b} Outputs Delay`, 'Amount'), 'Time', 'ms', 0, 10, { step: 0.02 }),
    },
    muteL: onoff(sv('OutputGains', `${b}LeftOutputMute`), `${b} L mute`),
    muteR: onoff(sv('OutputGains', `${b}RightOutputMute`), `${b} R mute`),
  }])),
  meters: {
    inputs: [1, 2].map((i) => meter(sv('InputMeters', `Channel_${i}_Level`), i === 1 ? 'In L' : 'In R')),
    outputs: [1, 2, 3, 4, 5, 6].map((i) => meter(sv('OutputMeters', `Channel_${i}_Level`), `Out ${i}`)),
  },
  rta: {
    title: 'RTA',
    rate: pick(sv('RTA', 'Rate'), 'Rate', ['Slow', 'Fast']),
    offset: num(sv('RTA', 'Gain'), 'Offset', 'db', 0, 40, { step: 1 }),
    bars: sv('RTA', 'AllMeters'),
  },
  gen: {
    title: 'Signal generator',
    mode: pick(sv('SignalGenerator', 'Signal Generator'), 'Signal', ['Off', 'Pink', 'White']),
    level: num(sv('SignalGenerator', 'Signal Amplitude'), 'Level', 'db', -60, 0, { step: 0.5 }),
  },
  presets: {
    name: (i) => storage(`Name_${i}`),
    recall: storage('Recall'),
    store: storage('Store'),
    count: 75,
  },
};

/** Every block that appears in the signal-flow strip, with the SV holding its on/off state. */
export const FLOW = [
  { id: 'geq', label: 'GEQ', state: MODULES.geq.stereo.enable.path },
  { id: 'autoeq', label: 'AutoEQ', state: MODULES.autoeq.enable.path },
  { id: 'afs', label: 'AFS', state: MODULES.afs.enable.path },
  { id: 'sub', label: 'Sub synth', state: MODULES.sub.enable.path },
  { id: 'comp', label: 'Compressor', state: MODULES.comp.enable.path },
  { id: 'indelay', label: 'Input delay', state: MODULES.indelay.enable.path },
  { id: 'xover', label: 'Crossover', state: null },
];

/** All paths with a defined value type, for the simulator. */
export function allParams() {
  const out = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.kind && o.path) { out.push(o); return; }
    for (const v of Object.values(o)) {
      if (typeof v === 'function') continue;
      walk(v);
    }
  };
  walk(MODULES);
  for (const b of ['Band_1', 'Band_2', 'Band_3', 'MonoSub']) walk(MODULES.xover.band(b));
  return out;
}
