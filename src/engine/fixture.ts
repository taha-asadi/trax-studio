import type {
  ApplyContext,
  Capabilities,
  Clip,
  HostAdapter,
  MidiNote,
  Operation,
  OperationReceipt,
  OperationStatus,
  ProducerIntent,
  Session,
  Track,
} from '../contracts';
import { clipRange, copy, fingerprint, HostOperationError, now, overlaps } from './utils';
import { validateAutomation, validateClip, validateSession } from './validation';

export const FIXTURE_CAPABILITIES: Capabilities = {
  read: true,
  addMidiClip: true,
  addAudioClip: true,
  addAutomation: true,
  restoreOwned: true,
  operationStatus: true,
  noteExpression: true,
  linkedRouting: true,
  audition: true,
  limitations: [
    'Original synthetic in-memory host. This is not Ableton or a third-party plugin render.',
    'Only explicit loop/offset, MIDI note/expression and declared audio marker semantics are supported.',
  ],
};
function note(id: string, pitch: number, start: number, duration: number, velocity = 90): MidiNote {
  return {
    id,
    pitch,
    start,
    duration,
    velocity,
    muted: false,
    probability: 1,
    velocityDeviation: 0,
    releaseVelocity: 64,
  };
}
function track(
  id: string,
  name: string,
  role: Track['role'],
  color: string,
  gainDb: number,
): Track {
  return {
    id,
    name,
    role,
    roleSource: 'fixture',
    color,
    muted: false,
    gainDb,
    devices: [
      { id: `${id}-voice`, name: 'Original fixture synth', kind: 'instrument', parameters: [] },
      {
        id: `${id}-filter`,
        name: 'Fixture low-pass',
        kind: 'effect',
        parameters: [
          { id: 'cutoff', name: 'Cutoff', value: 1, unit: 'normalized', automatable: true },
        ],
      },
    ],
    routing: { output: 'master' },
    linkedTrackIds: [],
  };
}
export function createFixtureSession(): Session {
  const tracks = [
    track('kick', '01 · Foundation', 'kick', '#f6a864', -10),
    track('bass', '02 · Sub movement', 'bass', '#a68aff', -15),
    track('lead', '03 · Glass motif', 'lead', '#66dbcb', -18),
    track('hats', '04 · Open air', 'hats', '#e5cc83', -20),
    track('pad', '05 · Soft horizon', 'pad', '#77a7ea', -25),
    track('fx', '06 · Last-beat spark', 'fx', '#ef8da6', -24),
  ];
  const notes: Record<string, MidiNote[]> = {
    kick: Array.from({ length: 32 }, (_, i) => note(`kick-${i}`, 36, i, 0.22, 100)),
    bass: Array.from({ length: 64 }, (_, i) =>
      note(
        `bass-${i}`,
        [33, 33, 33, 36, 33, 33, 40, 31][Math.floor(i / 8)] ?? 33,
        i * 0.5 + 0.25,
        0.21,
        i % 2 ? 78 : 94,
      ),
    ),
    lead: Array.from({ length: 24 }, (_, i) =>
      note(
        `lead-${i}`,
        [69, 72, 76, 72, 67, 69][i % 6]!,
        Math.floor(i / 6) * 8 + [0, 1.5, 3, 4.75, 6, 7][i % 6]!,
        [0.4, 0.3, 0.5, 0.25, 0.3, 0.6][i % 6]!,
        82 - (i % 3) * 5,
      ),
    ),
    hats: Array.from({ length: 64 }, (_, i) =>
      note(`hats-${i}`, 42, i * 0.5 + 0.25, 0.12, i % 2 ? 50 : 72),
    ),
    pad: [
      note('pad-a', 57, 0, 7.7, 45),
      note('pad-c', 60, 8, 7.7, 45),
      note('pad-e', 64, 16, 7.7, 45),
      note('pad-g', 55, 24, 7.7, 45),
    ],
    fx: [
      note('fx-1', 81, 15.5, 0.25, 60),
      note('fx-2', 84, 31, 0.2, 65),
      note('fx-3', 88, 31.5, 0.2, 55),
    ],
  };
  const clips: Clip[] = tracks.map((t) => ({
    id: `source-${t.id}`,
    trackId: t.id,
    name: `${t.name} · core`,
    kind: 'midi',
    start: 0,
    duration: 32,
    startOffset: 0,
    loop: { enabled: true, start: 0, end: 32 },
    muted: false,
    notes: notes[t.id]!,
  }));
  return {
    id: 'trax-original-fixture-v1',
    revision: 'fixture-r0',
    name: 'AFTERHOURS / original workflow fixture',
    mode: 'fixture',
    connectionId: 'fixture-local-v1',
    tempo: 126,
    tempoChanges: false,
    meter: { numerator: 4, denominator: 4 },
    tracks,
    clips,
    automation: [],
    capabilities: copy(FIXTURE_CAPABILITIES),
    fixtureNotice:
      'Original synthesized test material. Musical acceptance is yours; native Ableton is a separate connection.',
  };
}
export function defaultIntent(session: Session = createFixtureSession()): ProducerIntent {
  const hats = session.tracks.filter((t) => t.role === 'hats');
  return {
    workflow: 'develop',
    source: { start: 0, end: 32, unit: 'beats' },
    destination: { start: 64, end: 128, unit: 'beats' },
    trackIds: session.tracks.map((t) => t.id),
    protectedTrackIds: session.tracks
      .filter((t) => ['kick', 'bass', 'lead'].includes(t.role))
      .map((t) => t.id),
    protections: ['source', 'notes', 'timing', 'expression', 'sound', 'routing'],
    variations: hats.length === 1 ? [{ trackId: hats[0]!.id, omitPasses: [0] }] : [],
    genre: 'tech-house',
    instruction:
      'Develop the accepted eight-bar core into sixteen bars. Keep kick, bass and lead unchanged. Bring the hats in for the second pass.',
    acceptedCore: true,
  };
}
export interface FixtureState {
  session: Session;
  receipts: OperationReceipt[];
}
export interface FixtureOptions {
  onPersist?: (state: FixtureState) => Promise<void>;
  beforeApply?: (operation: Operation) => Promise<void>;
}
export class FixtureHost implements HostAdapter {
  private session: Session;
  private receipts: Map<string, OperationReceipt>;
  constructor(
    session: Session = createFixtureSession(),
    receipts: OperationReceipt[] = [],
    private readonly options: FixtureOptions = {},
  ) {
    validateSession(session);
    if (session.mode !== 'fixture')
      throw new HostOperationError('rejected', 'Fixture host cannot claim a native session.');
    this.session = copy(session);
    this.receipts = new Map(receipts.map((r) => [r.operationId, copy(r)]));
  }
  async read(): Promise<Session> {
    return copy(this.session);
  }
  exportState(): FixtureState {
    return { session: copy(this.session), receipts: [...this.receipts.values()].map(copy) };
  }
  private async persist(): Promise<void> {
    await this.options.onPersist?.(this.exportState());
  }
  private context(context: ApplyContext): void {
    if (context.sessionId !== this.session.id || context.connectionId !== this.session.connectionId)
      throw new HostOperationError('rejected', 'Session or connection changed.');
    if (context.expectedRevision !== this.session.revision)
      throw new HostOperationError('rejected', 'Session revision changed before operation.');
  }
  private bump(): void {
    const n = Number(this.session.revision.match(/(\d+)$/)?.[1] ?? 0);
    this.session.revision = `fixture-r${n + 1}`;
  }
  async operationStatus(operationId: string): Promise<OperationStatus> {
    const receipt = this.receipts.get(operationId);
    return receipt ? { status: receipt.status, receipt: copy(receipt) } : { status: 'not_found' };
  }
  async apply(operation: Operation, context: ApplyContext): Promise<OperationReceipt> {
    // The operation ID is bound to a complete payload. Retrying never adds a second object.
    const object = operation.type === 'add_clip' ? operation.clip : operation.automation;
    const existing = this.receipts.get(operation.id);
    if (existing) {
      if (
        existing.taskId !== operation.taskId ||
        existing.sessionId !== context.sessionId ||
        existing.fingerprint !== fingerprint(object)
      )
        throw new HostOperationError(
          'rejected',
          'Operation identity was reused with different content.',
        );
      if (existing.status === 'restored')
        throw new HostOperationError(
          'rejected',
          'This operation was already restored. Create a new plan.',
        );
      return copy(existing);
    }
    await this.options.beforeApply?.(copy(operation));
    this.context(context);
    if (object.ownerTaskId !== operation.taskId || !operation.id || !operation.taskId)
      throw new HostOperationError('rejected', 'Operation ownership is invalid.');
    const track = this.session.tracks.find((t) => t.id === object.trackId);
    if (!track) throw new HostOperationError('rejected', 'Target track no longer exists.');
    if (
      this.session.clips.some((c) => c.id === object.id) ||
      this.session.automation.some((a) => a.id === object.id)
    )
      throw new HostOperationError('rejected', 'Destination identity is already present.');
    try {
      if (operation.type === 'add_clip') {
        validateClip(operation.clip);
        if (
          !this.session.capabilities[
            operation.clip.kind === 'midi' ? 'addMidiClip' : 'addAudioClip'
          ]
        )
          throw new Error('Clip capability unavailable.');
        if (operation.clip.unsupportedSemantics?.length)
          throw new Error('Clip semantics are unsupported.');
        if (
          this.session.clips.some(
            (c) =>
              c.trackId === object.trackId && overlaps(clipRange(c), clipRange(operation.clip)),
          )
        )
          throw new Error('Destination contains a clip.');
        if (
          this.session.automation.some(
            (a) => a.trackId === object.trackId && overlaps(a.range, clipRange(operation.clip)),
          )
        )
          throw new Error('Destination contains automation.');
      } else {
        validateAutomation(operation.automation);
        if (!this.session.capabilities.addAutomation)
          throw new Error('Automation capability unavailable.');
        if (
          !track.devices.some(
            (d) =>
              d.id === operation.automation.deviceId &&
              d.parameters.some((p) => p.id === operation.automation.parameterId && p.automatable),
          )
        )
          throw new Error('Parameter unavailable.');
        if (
          this.session.automation.some(
            (a) =>
              a.trackId === object.trackId &&
              a.deviceId === operation.automation.deviceId &&
              a.parameterId === operation.automation.parameterId &&
              a.range.start <= operation.automation.range.end &&
              a.range.end >= operation.automation.range.start,
          )
        )
          throw new Error('Automation destination is occupied.');
      }
    } catch (error) {
      throw new HostOperationError(
        'rejected',
        error instanceof Error ? error.message : 'Operation rejected.',
      );
    }
    if (operation.type === 'add_clip') this.session.clips.push(copy(operation.clip));
    else this.session.automation.push(copy(operation.automation));
    this.bump();
    const receipt: OperationReceipt = {
      operationId: operation.id,
      taskId: operation.taskId,
      sessionId: this.session.id,
      type: operation.type,
      objectId: object.id,
      fingerprint: fingerprint(object),
      revision: this.session.revision,
      appliedAt: now(),
      status: 'applied',
    };
    this.receipts.set(operation.id, receipt);
    await this.persist();
    return copy(receipt);
  }
  async restore(receipt: OperationReceipt, context: ApplyContext): Promise<OperationReceipt> {
    const known = this.receipts.get(receipt.operationId);
    if (
      !known ||
      known.fingerprint !== receipt.fingerprint ||
      known.taskId !== receipt.taskId ||
      known.sessionId !== context.sessionId
    )
      throw new HostOperationError('rejected', 'No matching owned operation receipt.');
    if (known.status === 'restored') return copy(known);
    this.context(context);
    const object =
      known.type === 'add_clip'
        ? this.session.clips.find((c) => c.id === known.objectId)
        : this.session.automation.find((a) => a.id === known.objectId);
    if (!object || fingerprint(object) !== known.fingerprint || object.ownerTaskId !== known.taskId)
      throw new HostOperationError(
        'recovery_conflict',
        'Candidate material was changed or removed after TRAX created it. Human changes were preserved.',
      );
    if (known.type === 'add_clip')
      this.session.clips = this.session.clips.filter((c) => c.id !== known.objectId);
    else this.session.automation = this.session.automation.filter((a) => a.id !== known.objectId);
    this.bump();
    const restored: OperationReceipt = {
      ...known,
      status: 'restored',
      revision: this.session.revision,
    };
    this.receipts.set(receipt.operationId, restored);
    await this.persist();
    return copy(restored);
  }
  /** Tests simulate a human host edit; this is never exposed as an application IPC. */
  async simulateHumanEdit(edit: (session: Session) => void): Promise<void> {
    const changed = copy(this.session);
    edit(changed);
    validateSession(changed);
    this.session = changed;
    this.bump();
    await this.persist();
  }
}
