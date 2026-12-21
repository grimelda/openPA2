// The PA2's own AFS wizard, as the official DriveRack PA2 Control app (1.1.4) drives it.
//
// The wizard runs on the unit as a state machine [bin]:
//   - the app starts it by writing "StartAFS" to \\Node\Wizard\SV\WizardState, and follows that SV;
//   - it moves on by writing "Next" (or "Previous", "Cancel", "Exit") to \\Node\Wizard\SV\WizardEvent;
//   - Yes/No prompts write "Yes"/"No" to \\Node\Wizard\SV\WizardChoice before "Next";
//   - SetFilters edits \\Preset\Afs\SV\MaxFixedFilters, SetType edits \\Preset\Afs\SV\ContentMode.
// The headings below are the app's own texts (its wizard XML resources); kind says what each screen
// needs. The state order is how the unit sequences them, as far as the app shows; the unit decides.
import { node } from './codec.js';

export const WIZARD = {
  state: node('Node\\Wizard\\SV\\WizardState'),
  event: node('Node\\Wizard\\SV\\WizardEvent'),
  choice: node('Node\\Wizard\\SV\\WizardChoice'),
};

export const AFS_WIZARD_STATES = {
  StartAFS: { kind: 'wait', heading: 'Starting the AFS wizard…' },
  AFSConnectMic: { kind: 'next', heading: 'Perform sound check and set up a rough mix for all mics.' },
  AFSGatesOff: { kind: 'next', heading: 'Bypass any active noise gates.' },
  GainDown: { kind: 'next', heading: 'Fully lower mixer outputs.' },
  PromptDefaultFilters: { kind: 'yesno', heading: 'Use the default number of 6 fixed filters?' },
  SetFilters: { kind: 'filters', heading: 'Select the number of fixed filters.' },
  SetType: { kind: 'type', heading: 'Select the AFS filter type (width).' },
  GainUp: { kind: 'gainup', heading: 'Slowly raise mixer outputs.' },
  GainStop: { kind: 'wait', heading: 'Fixed filters set… stop raising mixer outputs.' },
  PromptAFSDone: { kind: 'yesno', heading: 'Are you done setting fixed filters?' },
  GainPerformance: { kind: 'next', heading: 'Lower mixer outputs to performance level.' },
  AFSResult: { kind: 'next', heading: 'AFS live filters now active.' },
  AFSComplete: { kind: 'done', heading: 'AFS wizard complete.' },
};

export const isAfsWizardState = (s) => Object.prototype.hasOwnProperty.call(AFS_WIZARD_STATES, s);

/**
 * A stand-in for the unit's wizard, for the demo only. Given the current state and an event
 * ({ event } or { choice }), returns the next state. The real unit's order may differ.
 */
export function simAfsWizardNext(state, { event, choice, filtersFull = false } = {}) {
  if (event === 'Exit' || event === 'Cancel') return 'Inactive';
  const order = ['StartAFS', 'AFSConnectMic', 'AFSGatesOff', 'GainDown', 'PromptDefaultFilters', 'SetFilters', 'SetType', 'GainUp', 'GainStop', 'PromptAFSDone', 'GainPerformance', 'AFSResult', 'AFSComplete'];
  const i = order.indexOf(state);
  if (event === 'Previous') return i > 1 ? order[i - 1] : state;
  if (event === 'Tick') return state === 'StartAFS' ? 'AFSConnectMic' : state === 'GainUp' && filtersFull ? 'GainStop' : state === 'GainStop' ? 'PromptAFSDone' : state === 'AFSComplete' ? 'Inactive' : state;
  if (event !== 'Next' || i < 0) return state;
  if (state === 'PromptDefaultFilters') return choice === 'No' ? 'SetFilters' : 'SetType';
  if (state === 'PromptAFSDone') return choice === 'No' ? 'GainUp' : 'GainPerformance';
  if (state === 'GainUp') return 'GainStop';
  return order[i + 1] || 'Inactive';
}
