import packageMetadata from '../../package.json';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ArrowUpRight,
  AudioLines,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Expand,
  FolderOpen,
  History,
  Layers3,
  LoaderCircle,
  Minimize2,
  MoreHorizontal,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  Volume2,
  Waves,
  X,
  Download,
} from 'lucide-react';
import type {
  EngineSnapshot,
  Plan,
  ProducerIntent,
  Range,
  Role,
  Session,
  Workflow,
  SectionRequest,
  LayerChoice,
} from '../contracts';
import { defaultIntent } from '../engine';
import { describeDrumEntry, drumGroup } from '../engine/drums';
import { discoverMaterial, type Confidence } from '../engine/material';
import { suggestDestination, type PlanRequest, type PlanRequestResult } from '../engine/request';
import { proposeNextMoves } from '../engine/suggestions';
import { projectSampleNames } from '../catalog/rank';
import {
  describeContextLine,
  describeStartingContext,
  proposeNextSteps,
  type NextStep,
} from '../engine/context';
import {
  host,
  type ConnectionView,
  type LibraryResult,
  type NativeAuthorizationView,
  type NativePlaybackView,
  type NativeSelectionSupportView,
  type ProjectPreferences,
  type ProviderSettingsInput,
  type ProviderStatusView,
} from './host';
import { MusicalCanvas } from './MusicalCanvas';
import { Waveform } from './Waveform';
import { BrainView } from './BrainView';
import { CatalogView } from './CatalogView';
import { DrumControl } from './DrumControl';
import { useAudio } from './use-audio';

type Tab = 'studio' | 'audio' | 'library' | 'history' | 'connection' | 'brain';
export const APP_VERSION = packageMetadata.version;
const goals: Record<Workflow, string> = {
  develop: 'Build the arrangement from the loop',
  intro: 'Make an intro',
  outro: 'Make an outro',
  contrast: 'Make a contrasting section',
  automation: 'Shape the demo pad filter',
};
const sectionNames: Record<SectionRequest['kind'], string> = {
  intro: 'Intro',
  core: 'Loop',
  variation: 'Variation',
  outro: 'Outro',
  contrast: 'Breakdown',
};
const sectionPresets: { id: string; label: string; sections: SectionRequest['kind'][] }[] = [
  { id: 'intro+core+outro', label: 'Intro → loop → outro', sections: ['intro', 'core', 'outro'] },
  {
    id: 'intro+core+variation+outro',
    label: 'Intro → loop → variation → outro',
    sections: ['intro', 'core', 'variation', 'outro'],
  },
  {
    id: 'core+variation+outro',
    label: 'Loop → variation → outro',
    sections: ['core', 'variation', 'outro'],
  },
  {
    id: 'core+contrast+core',
    label: 'Loop → breakdown → loop',
    sections: ['core', 'contrast', 'core'],
  },
];
const statusLabels: Record<string, string> = {
  planned: 'Ready',
  applying: 'Applying',
  verifying: 'Checking the result',
  verified: 'Applied and checked',
  auditioned: 'Played · your decision',
  kept: 'Kept',
  restored: 'Reverted',
  stopped: 'Stopped · applied part remains',
  stopping: 'Stopping',
  unknown_completion: 'Needs reconciliation',
  failed: 'Needs attention',
  recovery_conflict: 'Revert needs review',
  partial_failure: 'Partly applied · review',
  restoring: 'Reverting',
};
const roleLabels: Record<Role, string> = {
  kick: 'Kick',
  bass: 'Bass',
  lead: 'Lead',
  hats: 'Hats',
  percussion: 'Percussion',
  pad: 'Pad',
  fx: 'FX',
  vocal: 'Vocal',
  unknown: 'Unknown part',
};
const modeLabels: Record<string, string> = {
  none: '',
  'local-guided': 'Wording interpreted by the local rules on this Mac.',
  'configured-provider': 'Wording interpreted by the approved model, then checked locally.',
  'official-assistant':
    'Wording interpreted by the official Claude Code client on this Mac with your sign-in, through TRAX’s own tools, then checked locally.',
  'local-model':
    'Wording interpreted by the on-device model (Qwen2.5-1.5B on MLX), then checked locally.',
};
const confidenceLabels: Record<Confidence, string> = {
  confirmed: '',
  likely: 'likely',
  possible: 'possibly',
  unknown: '',
};
/** Electron wraps main-process errors; the producer sees the reason, never the transport. */
function friendlyError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Error: /, '')
    .trim();
  if (/STALE_REVISION|stale|changed after|Refresh the actual complete Live state/i.test(message))
    return `Live changed since this preview. Preview again to refresh the proposal. (${message})`;
  if (/TRANSPORT_ACTIVE|Stop Live playback|Stop all recording/i.test(message))
    return 'Stop Live’s transport first, then try again.';
  if (/Untrusted client|Request exceeds limit/i.test(message))
    return 'That request was refused by the app boundary. Reload TRAX and try again.';
  return message || 'That action could not complete.';
}
const num = (value: number) =>
  Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
const bar = (beat: number) => beat / 4 + 1;
const bars = (range: Range) => (range.end - range.start) / 4;
/** "8 bars from bar 1". An 8-bar range from bar 1 ends at the start of bar 9. */
const rangeSummary = (range: Range) =>
  `${num(bars(range))} ${bars(range) === 1 ? 'bar' : 'bars'} from bar ${num(bar(range.start))}`;
const rangeDetail = (range: Range) =>
  `Beats ${num(range.start)} to ${num(range.end)} · ends at the start of bar ${num(bar(range.end))}`;
const list = (names: string[]) =>
  names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
const time = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
const taskFor = (snapshot: EngineSnapshot, plan: Plan | null) =>
  plan ? (snapshot.tasks.find((t) => t.planId === plan.id) ?? null) : null;
function initialIntent(session: Session, genre: ProducerIntent['genre']): ProducerIntent {
  if (session.mode === 'fixture') {
    // Keep throughout is the default; a saved explicit choice is restored from its plan instead.
    const base = defaultIntent(session);
    return {
      ...base,
      genre,
      variations: [],
      instruction:
        'Build a sixteen-bar arrangement from the eight-bar loop. Keep the kick and bass unchanged.',
    };
  }
  // The working region starts as Live's loop brace when it is readable and bounded; otherwise
  // the first complete clip. Nothing here is a highlighted-selection claim.
  const brace = session.native?.selection;
  const first = session.clips.find((clip) => !clip.unsupportedSemantics?.length);
  let start = first ? Math.floor(first.start / 4) * 4 : 0;
  let end = first ? Math.ceil((first.start + first.duration) / 4) * 4 : 32;
  if (
    brace &&
    brace.loopStartBeat !== null &&
    brace.loopLengthBeats !== null &&
    brace.loopLengthBeats > 0 &&
    brace.loopLengthBeats <= 256
  ) {
    start = brace.loopStartBeat;
    end = brace.loopStartBeat + brace.loopLengthBeats;
  }
  const destination =
    Math.ceil(Math.max(end, ...session.clips.map((clip) => clip.start + clip.duration)) / 4) * 4;
  return {
    workflow: 'develop',
    source: { start, end, unit: 'beats' },
    destination: { start: destination, end: destination + (end - start), unit: 'beats' },
    trackIds: [],
    protectedTrackIds: [],
    protections: ['source', 'notes', 'timing', 'expression', 'sound', 'routing'],
    variations: [],
    genre,
    instruction: 'Repeat this region unchanged.',
    acceptedCore: true,
  };
}
function currentPlan(state: EngineSnapshot): Plan | undefined {
  return [...state.plans]
    .reverse()
    .find(
      (plan) =>
        plan.sessionId === state.session.id && plan.connectionId === state.session.connectionId,
    );
}
/**
 * A saved plan may carry an entry on a track that needed an explicit kick-free confirmation
 * (Drum Rack, trigger-like or whole-drum name). Reloading it restores that confirmation so the
 * saved choice is described as it was made, without widening it.
 */
function seedConfirmations(session: Session, intent: ProducerIntent): string[] {
  try {
    return drumGroup(session, intent)
      .excluded.filter(
        (item) =>
          item.confirmable &&
          intent.variations.some((v) => v.trackId === item.trackId && v.omitPasses.length),
      )
      .map((item) => item.trackId);
  } catch {
    return [];
  }
}
function describeVariation(name: string, omitPasses: number[], passes: number): string {
  if (omitPasses.length >= passes) return `${name} is left out entirely.`;
  if (omitPasses.length === 1 && omitPasses[0] === passes - 1)
    return `${name} leaves before the final repeat.`;
  const sorted = [...omitPasses].sort((a, b) => a - b);
  if (sorted.every((pass, index) => pass === index))
    return `${name} enters at repeat ${sorted.length + 1}.`;
  return `${name} is left out of ${omitPasses.length === 1 ? `repeat ${omitPasses[0]! + 1}` : `${omitPasses.length} repeats`}.`;
}
function Brand() {
  return (
    <span className="brand">
      <span className="brand-mark" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
      TRAX<span className="brand-studio">STUDIO</span>
    </span>
  );
}
export function App() {
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [intent, setIntent] = useState<ProducerIntent | null>(null);
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('studio');
  const [moreMenu, setMoreMenu] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [compact, setCompact] = useState(false);
  const [settings, setSettings] = useState(false);
  const [details, setDetails] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [connection, setConnection] = useState<ConnectionView | null>(null);
  const [selectionSupport, setSelectionSupport] = useState<NativeSelectionSupportView | null>(null);
  const [library, setLibrary] = useState<LibraryResult | null>(null);
  const [search, setSearch] = useState('');
  const [preferences, setPreferences] = useState<ProjectPreferences | null>(null);
  const [language, setLanguage] = useState('');
  const [requestResult, setRequestResult] = useState<PlanRequestResult | null>(null);
  const [excludeTrackIds, setExcludeTrackIds] = useState<string[]>([]);
  const [sections, setSections] = useState<SectionRequest[] | null>(null);
  /** The producer's per-track control choices, kept as choices so they mean the same for any destination length. */
  const [layerChoices, setLayerChoices] = useState<Record<string, LayerChoice>>({});
  /** The producer confirmed that nothing is triggered by the withheld tracks (host cannot verify). Reset by any edit. */
  const [acknowledgeUnknownDependencies, setAcknowledgeUnknownDependencies] = useState(false);
  /**
   * Every Preview carries a generation. A reply is applied only if it is still the newest request
   * and the inputs have not changed since; anything older is ignored, and the desktop is told to
   * stop interpreting it. Edits bump the generation so a late reply cannot overwrite them.
   */
  const requestSeq = useRef(0);
  const pendingRequest = useRef<{ id: string; seq: number; key: string } | null>(null);
  const invalidatePending = () => {
    requestSeq.current += 1;
    setAcknowledgeUnknownDependencies(false);
    const pending = pendingRequest.current;
    if (pending) {
      pendingRequest.current = null;
      setBusy(null);
      void host.cancelPlanRequest(pending.id).catch(() => {});
    }
  };
  const [catalogQuery, setCatalogQuery] = useState('');
  const [destinationEdited, setDestinationEdited] = useState(false);
  const [regionOpen, setRegionOpen] = useState(false);
  const [provider, setProvider] = useState<ProviderStatusView | null>(null);
  const [providerDraft, setProviderDraft] = useState<ProviderSettingsInput | null>(null);
  const [providerKey, setProviderKey] = useState('');
  const [authorization, setAuthorization] = useState<NativeAuthorizationView | null>(null);
  const [playRange, setPlayRange] = useState<Range | null>(null);
  const [volume, setVolume] = useState(22);
  const [confirmedDrumTrackIds, setConfirmedDrumTrackIds] = useState<string[]>([]);
  const [sourceOrigin, setSourceOrigin] = useState<{
    kind: 'loop-range';
    range: Range;
  } | null>(null);
  const [nativePlayback, setNativePlayback] = useState<NativePlaybackView | null>(null);
  const nativePlaybackActive = !!(
    nativePlayback?.playing ||
    nativePlayback?.starting ||
    nativePlayback?.transportRestore?.cursor === 'pending'
  );
  const [nativeCompletedTaskId, setNativeCompletedTaskId] = useState<string | null>(null);
  const nativeAuditionTask = useRef<string | null>(null);
  const nativePlaybackOwner = useRef<string | undefined>(undefined);
  /** Which native route owns the current transport request: a task audition or the source preview. */
  const nativePlaybackKind = useRef<'task' | 'source'>('task');
  const sessionIdentity = useRef<string | null>(null);
  const audio = useAudio();
  const nextMoves = useMemo(
    () => (snapshot && intent ? proposeNextMoves(snapshot.session, intent) : []),
    [snapshot, intent],
  );
  const lastTab = useRef<Tab>('studio');
  const dialogRef = useRef<HTMLElement>(null);
  const auditionTask = useRef<string | null>(null);
  const nativeStop = () =>
    nativePlaybackKind.current === 'source'
      ? host.nativeSourcePlayback('stop')
      : host.nativePlayback('stop', undefined, nativePlaybackOwner.current);
  const nativeStatus = () =>
    nativePlaybackKind.current === 'source'
      ? host.nativeSourcePlayback('status')
      : host.nativePlayback('status', undefined, nativePlaybackOwner.current);
  const stopAudio = () => {
    auditionTask.current = null;
    audio.stop();
    if (nativePlaybackActive) {
      nativeAuditionTask.current = null;
      void nativeStop()
        .then(setNativePlayback)
        .catch((e) => setError(String(e)));
    }
  };
  const refresh = useCallback(async () => {
    const state = await host.snapshot();
    const identity = `${state.session.mode}:${state.session.connectionId}:${state.session.id}`;
    if (sessionIdentity.current && sessionIdentity.current !== identity) {
      setIntent(initialIntent(state.session, 'unspecified'));
      setActivePlanId(null);
      setNativePlayback(null);
      nativePlaybackOwner.current = undefined;
      setNativeCompletedTaskId(null);
      nativeAuditionTask.current = null;
      setSourceOrigin(null);
      setConfirmedDrumTrackIds([]);
      setRequestResult(null);
      setExcludeTrackIds([]);
      setSections(null);
      setLayerChoices({});
      setAcknowledgeUnknownDependencies(false);
      setLayerChoices({});
      setSections(null);
      setLayerChoices({});
      setAcknowledgeUnknownDependencies(false);
      setLayerChoices({});
      setDestinationEdited(false);
    }
    sessionIdentity.current = identity;
    setSnapshot(state);
    return state;
  }, []);
  /** Read-only: whether the open Live copy is already authorized. Failures leave it unknown. */
  const loadAuthorization = useCallback(async (native: boolean) => {
    if (!native) {
      setAuthorization(null);
      return;
    }
    setAuthorization(await host.nativeAuthorization().catch(() => null));
  }, []);
  const loadProvider = useCallback(async () => {
    setProvider(await host.providerStatus().catch(() => null));
  }, []);
  useEffect(() => {
    let mounted = true;
    void Promise.all([host.snapshot(), host.preferences(), host.library(), host.connection()])
      .then(([state, prefs, assets, conn]) => {
        if (!mounted) return;
        sessionIdentity.current = `${state.session.mode}:${state.session.connectionId}:${state.session.id}`;
        setSnapshot(state);
        const saved = currentPlan(state);
        setIntent(saved?.intent ?? initialIntent(state.session, prefs.genre));
        if (saved) setConfirmedDrumTrackIds(seedConfirmations(state.session, saved.intent));
        setPreferences(prefs);
        setLibrary(assets);
        setConnection(conn);
        setActivePlanId(currentPlan(state)?.id ?? null);
        void loadAuthorization(state.session.mode === 'native');
        void loadProvider();
      })
      .catch((e) => setError(friendlyError(e)));
    const unlisten = host.onChanged(() => {
      void refresh().catch((e) => setError(String(e)));
    });
    return () => {
      mounted = false;
      unlisten();
    };
  }, [refresh, loadAuthorization, loadProvider]);
  // Playback of the whole candidate range completed in Live: record that fact (the main process
  // checks it against the bridge). It is playback evidence, never a listening or acceptance claim.
  useEffect(() => {
    if (!nativeCompletedTaskId || !snapshot) return;
    const completed = snapshot.tasks.find((item) => item.id === nativeCompletedTaskId);
    if (!completed || completed.status !== 'verified') return;
    setNativeCompletedTaskId(null);
    void host
      .auditioned(completed.id)
      .then(() => refresh())
      .catch((e) => setError(friendlyError(e)));
  }, [nativeCompletedTaskId, snapshot, refresh]);
  useEffect(() => {
    if (!nativePlaybackActive) return;
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void nativeStatus()
        .then((value) => {
          if (cancelled) return;
          setNativePlayback(value);
          if (
            value.completed &&
            !value.playing &&
            !value.starting &&
            value.transportPlaying !== true &&
            nativeAuditionTask.current
          ) {
            setNativeCompletedTaskId(nativeAuditionTask.current);
            nativeAuditionTask.current = null;
          }
        })
        .catch((e) => {
          if (!cancelled) {
            setError(friendlyError(e));
            setNativePlayback(null);
            nativeAuditionTask.current = null;
          }
        })
        .finally(() => {
          inFlight = false;
        });
    }, 400);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [nativePlaybackActive]);
  useEffect(() => {
    if (busy !== 'apply' && busy !== 'restore') return;
    // Progress comes from the engine's task state; the host is not re-observed for each poll.
    const timer = setInterval(() => {
      void refresh();
    }, 400);
    return () => clearInterval(timer);
  }, [busy, refresh]);
  useEffect(() => {
    document.documentElement.dataset.reducedMotion = preferences?.reducedMotion ? 'true' : 'false';
  }, [preferences?.reducedMotion]);
  useEffect(() => {
    if (!settings) return;
    void host
      .providerStatus()
      .then((status) => {
        setProvider(status);
        setProviderDraft({
          route: status.route,
          assistantModel: status.assistant.model,
          shareTrackNames: status.shareTrackNames,
          enabled: status.enabled,
          model: status.model,
          textConsent: status.textConsent,
          sessionSummaryConsent: status.sessionSummaryConsent,
          maxRequests: status.maxRequests,
          maxTotalCostUsd: status.maxTotalCostUsd,
        });
      })
      .catch(() => setProviderDraft(null));
    setProviderKey('');
    const previous = document.activeElement as HTMLElement | null;
    const modal = dialogRef.current;
    const first = modal?.querySelector<HTMLElement>('button,select,input,textarea');
    first?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !modal) return;
      const items = Array.from(
        modal.querySelectorAll<HTMLElement>('button:not(:disabled),select,input,textarea'),
      );
      const start = items[0],
        end = items.at(-1);
      if (event.shiftKey && document.activeElement === start) {
        event.preventDefault();
        end?.focus();
      } else if (!event.shiftKey && document.activeElement === end) {
        event.preventDefault();
        start?.focus();
      }
    };
    document.addEventListener('keydown', trap);
    return () => {
      document.removeEventListener('keydown', trap);
      previous?.focus();
    };
  }, [settings]);
  useEffect(() => {
    audio.player.onCompleted = () => {
      const id = auditionTask.current;
      auditionTask.current = null;
      if (snapshot?.session.mode === 'fixture' && id && audio.prepared?.target === 'candidate')
        void host
          .auditioned(id)
          .then(() => refresh())
          .catch((e) => setError(friendlyError(e)));
    };
    return () => {
      audio.player.onCompleted = () => {};
    };
  }, [audio.player, audio.prepared, refresh, snapshot?.session.mode]);
  useEffect(() => {
    if (
      snapshot &&
      audio.prepared?.target !== 'import' &&
      audio.prepared &&
      audio.prepared.association.sessionRevision !== snapshot.session.revision
    ) {
      auditionTask.current = null;
      audio.clear();
    }
  }, [snapshot?.session.revision, audio.prepared]);
  const plan = snapshot?.plans.find((p) => p.id === activePlanId) ?? null;
  const task = snapshot ? taskFor(snapshot, plan) : null;
  /** What is in the working region right now: observed clips, inferred parts, copy state. */
  const material = useMemo(
    () => (snapshot && intent ? discoverMaterial(snapshot.session, intent.source) : null),
    [snapshot, intent?.source],
  );
  const startingContext = useMemo(
    () => (snapshot && material ? describeStartingContext(material, snapshot.session) : null),
    [snapshot, material],
  );
  const startingSteps = useMemo(
    () => (startingContext && material ? proposeNextSteps(startingContext, material) : []),
    [startingContext, material],
  );
  const execute = async (name: string, action: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    setBusy(name);
    try {
      await action();
      await refresh();
    } catch (e) {
      const message = friendlyError(e);
      setError(
        /grant|authoriz|approved.*copy|working.copy/i.test(message) &&
          snapshot?.session.mode === 'native'
          ? `${message} Use “Authorize this saved copy” for the exact open copy, then try again.`
          : message,
      );
      await refresh().catch(() => {});
    } finally {
      setBusy(null);
    }
  };
  const updateIntent = (next: ProducerIntent) => {
    invalidatePending();
    setIntent(next);
    setActivePlanId(null);
    setRequestResult(null);
    auditionTask.current = null;
    nativeAuditionTask.current = null;
    setNativeCompletedTaskId(null);
    stopAudio();
    audio.clear();
  };
  /**
   * Region + goal in, proposal out. Scope is automatic (every copyable track in the region minus
   * anything left out here), the destination is derived unless edited, and explicit layer choices
   * from the controls override the knowledge defaults.
   */
  const preview = async (
    override?: ProducerIntent,
    explicitDestination: boolean = destinationEdited,
    excludes: string[] = excludeTrackIds,
    extras?: {
      goal?: string;
      resolution?: 'repeat_unchanged';
      sections?: SectionRequest[] | null;
      acknowledgeUnknownDependencies?: boolean;
      layerChoices?: Record<string, LayerChoice>;
    },
  ) => {
    const current = override ?? intent;
    if (!current || !snapshot) return;
    if (current.workflow === 'automation') {
      // The demo pad filter is an explicit scoped control, not a region request.
      await execute('plan', async () => {
        const next = await host.plan(current);
        setRequestResult(null);
        setActivePlanId(next.id);
        setDetails(false);
      });
      return;
    }
    const native = snapshot.session.mode === 'native';
    const chosenSections = extras && 'sections' in extras ? extras.sections : sections;
    const request: PlanRequest = {
      goal: extras?.goal ?? language,
      ...(extras?.resolution ? { resolution: extras.resolution } : {}),
      source: current.source,
      workflow: current.workflow,
      genre: current.genre,
      excludeTrackIds: excludes,
      ...(native ? {} : { trackIds: current.trackIds }),
      ...(native && !explicitDestination ? {} : { destination: current.destination }),
      ...(current.variations.length ? { variations: current.variations } : {}),
      ...(chosenSections?.length ? { sections: chosenSections } : {}),
      ...(Object.keys(extras?.layerChoices ?? layerChoices).length
        ? {
            layerChoices: Object.entries(extras?.layerChoices ?? layerChoices).map(
              ([trackId, choice]) => ({ trackId, choice }),
            ),
          }
        : {}),
      ...((extras?.acknowledgeUnknownDependencies ?? acknowledgeUnknownDependencies)
        ? { acknowledgeUnknownDependencies: true }
        : {}),
    };
    // An identical request already in flight is not sent twice (double click, repeated shortcut);
    // a different one supersedes the pending request, which is cancelled and later ignored.
    const key = JSON.stringify(request);
    if (pendingRequest.current?.key === key) return;
    invalidatePending();
    const seq = requestSeq.current;
    const id = `req-${Date.now().toString(36)}-${seq}`;
    pendingRequest.current = { id, seq, key };
    const stillCurrent = () => requestSeq.current === seq && pendingRequest.current?.id === id;
    setError(null);
    setNotice(null);
    setBusy('plan');
    try {
      const outcome = await host.planRequest({ ...request, requestId: id });
      if (!stillCurrent()) return;
      pendingRequest.current = null;
      setRequestResult(outcome.result);
      if (outcome.plan) {
        // A composed plan's merged, whole-destination pass omissions are not per-passage layer
        // choices; the controls keep showing the knowledge defaults for the next request.
        setIntent(
          outcome.plan.sections?.length
            ? { ...outcome.plan.intent, variations: [] }
            : outcome.plan.intent,
        );
        setActivePlanId(outcome.plan.id);
      } else setActivePlanId(null);
      setDetails(false);
      await refresh();
      if (native) await loadAuthorization(true);
    } catch (e) {
      if (!stillCurrent()) return;
      pendingRequest.current = null;
      const message = friendlyError(e);
      setError(
        /grant|authoriz|approved.*copy|working.copy/i.test(message) &&
          snapshot?.session.mode === 'native'
          ? `${message} Use “Authorize this saved copy” for the exact open copy, then try again.`
          : message,
      );
      await refresh().catch(() => {});
    } finally {
      if (pendingRequest.current?.id === id) pendingRequest.current = null;
      if (requestSeq.current === seq) setBusy(null);
    }
  };
  /** A next step that fits the starting material: fill the request from it and preview. */
  const takeStep = async (step: NextStep) => {
    if (!intent) return;
    if (step.kind === 'outside') {
      setNotice(step.reason);
      if (step.searchQuery) {
        setCatalogQuery(step.searchQuery);
        setTab('library');
      }
      return;
    }
    const next = structuredClone(intent);
    if (step.sourceRange) {
      next.source = { ...step.sourceRange };
      setSourceOrigin(null);
    }
    next.variations = step.variations ? step.variations.map((v) => ({ ...v })) : [];
    const goal = step.goal ?? '';
    const nextSections = step.sections ?? null;
    setLanguage(goal);
    setSections(nextSections);
    setIntent(next);
    await preview(next, undefined, undefined, { goal, sections: nextSections });
  };
  /** A refusal came with a concrete way forward; apply it and preview again. */
  const resolve = async (resolution: NonNullable<Plan['resolutions']>[number]) => {
    if (!intent) return;
    const next = structuredClone(intent);
    let explicitDestination = destinationEdited;
    let excludes = excludeTrackIds;
    if (resolution.kind === 'set_destination_bars') {
      next.destination.end = next.destination.start + resolution.bars * 4;
      explicitDestination = true;
      setDestinationEdited(true);
    } else if (resolution.kind === 'set_source_bars') {
      next.source.end = next.source.start + resolution.bars * 4;
      setSourceOrigin(null);
    } else if (resolution.kind === 'set_source_range') {
      next.source = { ...resolution.range };
      setSourceOrigin(null);
    } else if (resolution.kind === 'acknowledge_unknown_dependencies') {
      // The producer's explicit word, sent with this preview only; any edit clears it.
      setAcknowledgeUnknownDependencies(true);
      setIntent(next);
      setActivePlanId(null);
      setRequestResult(null);
      await preview(next, explicitDestination, excludes, { acknowledgeUnknownDependencies: true });
      return;
    } else if (resolution.kind === 'repeat_unchanged') {
      next.workflow = 'develop';
      next.variations = [];
      delete next.sections;
      delete next.acknowledgedUnknownDependencies;
      const goal = 'Repeat this region unchanged.';
      next.instruction = goal;
      setLanguage(goal);
      setSections(null);
      setLayerChoices({});
      setAcknowledgeUnknownDependencies(false);
      setDestinationEdited(true);
      setIntent(next);
      setActivePlanId(null);
      setRequestResult(null);
      await preview(next, true, excludes, {
        goal,
        sections: null,
        layerChoices: {},
        acknowledgeUnknownDependencies: false,
        resolution: 'repeat_unchanged',
      });
      setNotice('Request changed to an exact repeat. Review the new preview before applying.');
      return;
    } else if (resolution.kind === 'keep_tracks') {
      const kept = { ...layerChoices };
      for (const trackId of resolution.trackIds) kept[trackId] = 'keep';
      setLayerChoices(kept);
      next.variations = next.variations.filter((v) => !resolution.trackIds.includes(v.trackId));
      setIntent(next);
      setActivePlanId(null);
      setRequestResult(null);
      await preview(next, explicitDestination, excludes, { layerChoices: kept });
      return;
    } else {
      excludes = [...new Set([...excludeTrackIds, ...resolution.trackIds])];
      setExcludeTrackIds(excludes);
    }
    setIntent(next);
    setActivePlanId(null);
    setRequestResult(null);
    setNotice(`${resolution.label}. Previewing again.`);
    // Preview with the updated values directly; state updates land after this call.
    await preview(next, explicitDestination, excludes);
  };
  const audition = async (target: 'source' | 'candidate') => {
    if (!snapshot || !intent) return;
    const range =
      target === 'source'
        ? (plan?.intent.source ?? intent.source)
        : (plan?.intent.destination ?? intent.destination);
    setPlayRange(range);
    if (snapshot.session.mode === 'native') {
      await execute('native-playback', async () => {
        audio.clear();
        nativeAuditionTask.current =
          target === 'candidate' && task && ['verified', 'auditioned'].includes(task.status)
            ? task.id
            : null;
        setNativeCompletedTaskId(null);
        try {
          if (target === 'source') {
            // Pre-Apply source playback: bounded Live transport of the source range only.
            nativePlaybackKind.current = 'source';
            try {
              setNativePlayback(await host.nativeSourcePlayback('start', range));
            } catch (error) {
              // A timed-out start may still be playing; keep it stoppable from here.
              const status = await host.nativeSourcePlayback('status').catch(() => null);
              if (status && (status.playing || status.starting)) setNativePlayback(status);
              throw error;
            }
          } else {
            nativePlaybackKind.current = 'task';
            nativePlaybackOwner.current = task?.id;
            setNativePlayback(await host.nativePlayback('start', range, task?.id));
          }
        } catch (error) {
          nativeAuditionTask.current = null;
          throw error;
        }
      });
      return;
    }
    const prepared = await audio.prepare(snapshot.session, range, target);
    if (prepared) {
      auditionTask.current =
        target === 'candidate' && task && ['verified', 'auditioned'].includes(task.status)
          ? task.id
          : null;
      await audio.play(prepared);
    }
  };
  const importAudio = async () => {
    if (!snapshot) return;
    await execute('import', async () => {
      const file = await host.chooseAudio();
      if (file) {
        stopAudio();
        setPlayRange(null);
        await audio.importFile(file, snapshot.session);
        setTab('audio');
      }
    });
  };
  const chooseFolder = async () =>
    execute('folder', async () => {
      const result = await host.chooseFolder();
      if (result) setLibrary(result);
    });
  const toggleCompact = async () => {
    const next = !compact;
    setCompact(next);
    setMoreMenu(false);
    if (next) {
      lastTab.current = tab;
      setTab('studio');
    } else setTab(lastTab.current);
    await host.compact(next);
  };
  const newTask = () => {
    if (!snapshot) return;
    stopAudio();
    audio.clear();
    const next = initialIntent(snapshot.session, preferences?.genre ?? 'unspecified');
    if (snapshot.session.mode === 'fixture') {
      const max = Math.max(64, ...snapshot.session.clips.map((c) => c.start + c.duration));
      next.destination = {
        start: Math.ceil(max / 32) * 32,
        end: Math.ceil(max / 32) * 32 + 64,
        unit: 'beats',
      };
    }
    setNativeCompletedTaskId(null);
    nativeAuditionTask.current = null;
    next.genre = preferences?.genre ?? 'tech-house';
    setIntent(next);
    setActivePlanId(null);
    setSourceOrigin(null);
    setConfirmedDrumTrackIds([]);
    setRequestResult(null);
    setExcludeTrackIds([]);
    setSections(null);
    setLayerChoices({});
    setAcknowledgeUnknownDependencies(false);
    setDestinationEdited(false);
    setTab('studio');
    setLanguage('');
    setNotice(null);
  };
  const changeMode = async (mode: 'fixture' | 'native') => {
    await execute('mode', async () => {
      if (nativePlaybackActive) setNativePlayback(await nativeStop());
      audio.clear();
      const state = await host.setMode(mode);
      sessionIdentity.current = `${state.session.mode}:${state.session.connectionId}:${state.session.id}`;
      setSnapshot(state);
      const saved = currentPlan(state);
      setIntent(saved?.intent ?? initialIntent(state.session, preferences?.genre ?? 'unspecified'));
      setActivePlanId(saved?.id ?? null);
      setNativePlayback(null);
      nativePlaybackOwner.current = undefined;
      setNativeCompletedTaskId(null);
      nativeAuditionTask.current = null;
      setSourceOrigin(null);
      setConfirmedDrumTrackIds(saved ? seedConfirmations(state.session, saved.intent) : []);
      setRequestResult(null);
      setExcludeTrackIds([]);
      setSections(null);
      setLayerChoices({});
      setAcknowledgeUnknownDependencies(false);
      setLayerChoices({});
      setSections(null);
      setLayerChoices({});
      setAcknowledgeUnknownDependencies(false);
      setLayerChoices({});
      setDestinationEdited(false);
      setTab('studio');
      setConnection(await host.connection());
      await loadAuthorization(state.session.mode === 'native');
    });
  };
  const restoreTask = (id: string) =>
    execute('restore', async () => {
      audio.stop();
      if (snapshot?.session.mode === 'native') {
        nativePlaybackKind.current = 'task';
        setNativePlayback(await host.nativePlayback('stop', undefined, id));
      }
      nativeAuditionTask.current = null;
      setNativeCompletedTaskId(null);
      return host.restore(id);
    });
  const useLoopRange = async () => {
    if (!snapshot || !intent) return;
    await execute('loop-range', async () => {
      // Reading the loop brace edits nothing, starts nothing and never changes the brace itself.
      const state = await refresh();
      const selection = state.session.native?.selection;
      if (
        !selection ||
        selection.loopStartBeat === null ||
        selection.loopLengthBeats === null ||
        !(selection.loopLengthBeats > 0)
      )
        throw new Error('Live did not report a readable loop brace. Set the source bars manually.');
      if (selection.loopLengthBeats > 256)
        throw new Error(
          `The Live loop brace spans ${num(selection.loopLengthBeats / 4)} bars. Native arrangement supports at most 64 bars per source. Shorten the loop brace or set the bars manually.`,
        );
      const range: Range = {
        start: selection.loopStartBeat,
        end: selection.loopStartBeat + selection.loopLengthBeats,
        unit: 'beats',
      };
      const next = structuredClone(intent);
      const destinationLength = next.destination.end - next.destination.start;
      next.source = range;
      if (next.destination.start < range.end && next.destination.end > range.start)
        next.destination = {
          start: Math.ceil(range.end / 4) * 4,
          end: Math.ceil(range.end / 4) * 4 + destinationLength,
          unit: 'beats',
        };
      setSourceOrigin({ kind: 'loop-range', range });
      updateIntent(next);
      setNotice(
        `Source set from the Live loop brace: ${rangeSummary(range)}. Tracks with material in that range are included automatically.`,
      );
    });
  };
  if (!snapshot || !intent)
    return (
      <div className="loading-app">
        <Brand />
        <div className="loader-ribbon" />
        <p>{error ?? 'Opening TRAX…'}</p>
        {error && (
          <div className="startup-recovery">
            <button
              className="secondary-button"
              disabled={!!busy}
              onClick={() =>
                void execute('retry', async () => {
                  const state = await refresh();
                  setIntent(
                    currentPlan(state)?.intent ?? initialIntent(state.session, 'unspecified'),
                  );
                  setActivePlanId(currentPlan(state)?.id ?? null);
                })
              }
            >
              Retry connection
            </button>
            <button
              className="secondary-button"
              disabled={!!busy}
              onClick={() => void changeMode('fixture')}
            >
              Open demo project
            </button>
          </div>
        )}
      </div>
    );
  const session = snapshot.session;
  const isNative = session.mode === 'native';
  const liveBusy = nativePlaybackActive;
  const includedTrackIds = material
    ? material.copyableIds.filter((id) => !excludeTrackIds.includes(id))
    : [];
  const displayDestination =
    isNative && !destinationEdited && material && !material.empty
      ? suggestDestination(session, includedTrackIds, intent.source, bars(intent.destination))
      : intent.destination;
  const source = plan?.intent.source ?? intent.source,
    destination = plan?.intent.destination ?? displayDestination;
  const scopeTrackIds = plan ? plan.intent.trackIds : isNative ? includedTrackIds : intent.trackIds;
  const canKeep =
    task && ['verified', 'auditioned'].includes(task.status) && task.verification?.passed;
  const needsAuthorization = isNative && authorization !== null && !authorization.authorized;
  const canAudition = task && ['verified', 'auditioned', 'kept'].includes(task.status);
  const canRestore =
    task &&
    task.receipts.some((r) => r.status === 'applied') &&
    !['applying', 'restoring', 'stopping', 'restored'].includes(task.status);
  const cards =
    library?.entries.filter((e) =>
      `${e.name} ${e.relativeName}`.toLowerCase().includes(search.toLowerCase()),
    ) ?? [];
  const trackName = (id: string) => session.tracks.find((t) => t.id === id)?.name ?? id;
  const selectedTrackNames = scopeTrackIds.map(trackName);
  const passes = Math.max(
    1,
    Math.round(
      (intent.destination.end - intent.destination.start) /
        (intent.source.end - intent.source.start),
    ),
  );
  const updateLengths = (
    key: 'sourceStart' | 'sourceBars' | 'destinationStart' | 'destinationBars',
    value: number,
  ) => {
    if (!Number.isFinite(value)) return;
    // An emptied field reads as 0; never form a zero-length range or a negative start.
    if ((key === 'sourceBars' || key === 'destinationBars') && value <= 0) return;
    if ((key === 'sourceStart' || key === 'destinationStart') && value < 1) return;
    const next = structuredClone(intent);
    const sourceLength = next.source.end - next.source.start,
      destinationLength = next.destination.end - next.destination.start;
    if (key === 'sourceStart') {
      next.source.start = (value - 1) * 4;
      next.source.end = next.source.start + sourceLength;
    }
    if (key === 'sourceBars') next.source.end = next.source.start + value * 4;
    if (key === 'destinationStart') {
      next.destination.start = (value - 1) * 4;
      next.destination.end = next.destination.start + destinationLength;
    }
    if (key === 'destinationBars') next.destination.end = next.destination.start + value * 4;
    if (key === 'sourceStart' || key === 'sourceBars') setSourceOrigin(null);
    if (key === 'destinationStart' || key === 'destinationBars') setDestinationEdited(true);
    updateIntent(next);
  };
  const setGoal = (value: Workflow) => {
    const next = structuredClone(intent);
    if (next.workflow === 'automation' && value !== 'automation') {
      const base = defaultIntent(session);
      next.trackIds = base.trackIds;
      next.protectedTrackIds = base.protectedTrackIds;
      next.protections = base.protections;
      delete next.automation;
    }
    next.workflow = value;
    next.instruction = `${goals[value]} using existing material. Preserve the source and protected core.`;
    // Intro, outro and contrast get their layer change from the imported knowledge at preview
    // time unless a control below has set one explicitly. Nothing is invented here.
    updateIntent(next);
  };
  const shapeFilter = () => {
    if (!plan) return;
    const next: ProducerIntent = {
      ...defaultIntent(session),
      workflow: 'automation',
      protections: ['source', 'notes', 'timing', 'expression', 'routing'],
      source: plan.intent.source,
      destination: plan.intent.destination,
      trackIds: ['pad'],
      protectedTrackIds: [],
      variations: [],
      automation: {
        trackId: 'pad',
        deviceId: 'pad-filter',
        parameterId: 'cutoff',
        from: 0,
        to: 1,
        resetTo: 1,
      },
      instruction:
        'Open the existing demo pad filter across this passage and reset at the end. Keep the source, notes and other tracks intact.',
    };
    updateIntent(next);
  };
  const setLayerEntry = (trackId: string, value: string) => {
    // "Let TRAX decide" withdraws the producer's choice; "Every pass" is an explicit keep. The
    // two are different requests and are sent differently.
    if (value === 'auto') {
      setLayerChoices((current) => {
        const next = { ...current };
        delete next[trackId];
        return next;
      });
      updateIntent({
        ...intent,
        variations: intent.variations.filter((variation) => variation.trackId !== trackId),
      });
      return;
    }
    const choice: LayerChoice =
      value === 'second'
        ? 'enter_later'
        : value === 'exit'
          ? 'exit_final'
          : value === 'none'
            ? 'withhold_all'
            : 'keep';
    setLayerChoices((current) => ({ ...current, [trackId]: choice }));
    updateIntent({
      ...intent,
      variations: [
        ...intent.variations.filter((variation) => variation.trackId !== trackId),
        ...(value === 'all'
          ? []
          : [
              {
                trackId,
                omitPasses:
                  value === 'second'
                    ? [0]
                    : value === 'exit'
                      ? [passes - 1]
                      : Array.from({ length: passes }, (_, index) => index),
              },
            ]),
      ],
    });
  };
  const layerEntryValue = (trackId: string) => {
    const chosen = layerChoices[trackId];
    if (chosen)
      return chosen === 'keep'
        ? 'all'
        : chosen === 'enter_later'
          ? 'second'
          : chosen === 'exit_final'
            ? 'exit'
            : 'none';
    const variation = intent.variations.find((v) => v.trackId === trackId);
    const omitted = variation?.omitPasses ?? [];
    // No explicit choice and no omission: the knowledge decides ("auto"), which is not a keep.
    if (!variation) return 'auto';
    return !omitted.length
      ? 'all'
      : omitted.length === 1 && omitted[0] === 0
        ? 'second'
        : omitted.length === 1 && omitted[0] === passes - 1
          ? 'exit'
          : omitted.length === passes
            ? 'none'
            : 'custom';
  };
  const planDescription = plan
    ? (() => {
        const clips = plan.operations.filter((op) => op.type === 'add_clip');
        const clipTrackIds = new Set(clips.map((op) => op.clip.trackId));
        const names = session.tracks.filter((t) => clipTrackIds.has(t.id)).map((t) => t.name);
        const drums = describeDrumEntry(
          session,
          plan.intent,
          drumGroup(session, plan.intent, confirmedDrumTrackIds),
        );
        const sentences: string[] = [];
        if (plan.intent.workflow === 'automation') sentences.push(plan.summary);
        else if (clips.length) {
          if (plan.sections?.length)
            sentences.push(
              `${plan.sections.length} sections: ${plan.sections
                .map((s) => `${s.label} ${bars(s.range)} bars from bar ${num(bar(s.range.start))}`)
                .join(', ')}.`,
            );
          sentences.push(
            `Adds ${clips.length} clip ${clips.length === 1 ? 'copy' : 'copies'} on ${list(names)}.`,
          );
          if (drums.mode === 'later')
            sentences.push(
              `${list(drums.affectedNames)} ${drums.affectedNames.length === 1 ? 'enters' : 'enter'} after ${drums.afterBars} bars, at bar ${drums.entryBar}.`,
            );
          const total = Math.max(
            1,
            Math.round(
              (plan.intent.destination.end - plan.intent.destination.start) /
                (plan.intent.source.end - plan.intent.source.start),
            ),
          );
          const described = drums.mode === 'later' ? new Set(drums.affectedTrackIds) : new Set();
          for (const variation of plan.intent.variations.filter(
            (v) => v.omitPasses.length && !described.has(v.trackId),
          ))
            sentences.push(
              describeVariation(trackName(variation.trackId), variation.omitPasses, total),
            );
          sentences.push('Original clips unchanged.');
        }
        return {
          title:
            plan.intent.workflow === 'automation'
              ? plan.title
              : `${rangeSummary(plan.intent.destination)}`,
          sentences,
          trackNames: names,
        };
      })()
    : null;
  const nativeSourcePlaybackNote = (value: NativePlaybackView | null) => {
    if (!value || value.kind !== 'source-preview') return null;
    const restore = value.transportRestore;
    const played = value.completed
      ? 'Played the original in Live.'
      : (value.message ?? 'Playback ended before the range completed.');
    if (!restore) return played;
    if (value.humanTransportChange)
      return `${played} You changed the transport during playback, so TRAX left it as you set it.`;
    if (restore.cursor === 'pending') return `${played} Putting the transport back…`;
    const loopOk = restore.loop === 'restored' || restore.loop === 'unchanged';
    if (restore.cursor === 'restored' && loopOk && restore.loopBrace !== 'unavailable')
      return `${played} Transport cursor and loop settings were put back.`;
    if (restore.cursor === 'restored')
      return `${played} Cursor put back; loop state could not be confirmed.`;
    return `${played} Transport state could not be confirmed.`;
  };
  const modeLabel = isNative ? 'Ableton' : 'Demo project';
  const projectTitle = isNative ? session.name : 'Demo project';
  const navigate = (next: Tab) => {
    setTab(next);
    setMoreMenu(false);
  };
  const authorizeCopy = () =>
    execute('authorize', async () => {
      const approved = await host.approveNativeCopy();
      if (approved) setNotice('This saved copy is authorized for Play original and Apply.');
      await loadAuthorization(true);
    });
  const toggleExclude = (trackId: string, included: boolean) => {
    invalidatePending();
    setExcludeTrackIds(
      included ? excludeTrackIds.filter((id) => id !== trackId) : [...excludeTrackIds, trackId],
    );
    setActivePlanId(null);
    setRequestResult(null);
  };
  const regionTracks = material ? material.tracks.filter((t) => !t.container) : [];
  const trackState = (t: (typeof regionTracks)[number]) =>
    !t.contributes
      ? t.silentDependency
        ? 'Needed by another track'
        : 'No audible clip here'
      : t.copyable === 'complete'
        ? `${t.clips.length} complete ${t.clips.length === 1 ? 'clip' : 'clips'}`
        : (t.blockers[0] ?? 'Not supported for copying');
  return (
    <div className={`app ${compact ? 'compact' : ''}`}>
      <header className="titlebar">
        <Brand />
        <span className="titlebar-divider" />
        <span className="project-title">{projectTitle}</span>
        <div className="titlebar-actions">
          <button
            className={`mode-badge ${isNative ? 'native-mode' : ''}`}
            onClick={() => {
              if (!compact) navigate('connection');
            }}
            title={
              compact
                ? 'Expand the window to open the Ableton connection view'
                : 'Ableton connection'
            }
          >
            <i />
            {isNative ? 'ABLETON' : 'DEMO PROJECT'}
          </button>
          <button
            className="icon-button"
            onClick={() => void toggleCompact()}
            title={compact ? 'Expand window' : 'Compact window'}
            aria-label={compact ? 'Expand window' : 'Compact window'}
          >
            {compact ? <Expand size={16} /> : <Minimize2 size={16} />}
          </button>
          <button className="icon-button" aria-label="Settings" onClick={() => setSettings(true)}>
            <Settings2 size={17} />
          </button>
        </div>
      </header>
      {!compact && (
        <nav className="navigation" aria-label="Views">
          <div className="nav-tabs">
            {(
              [
                { id: 'studio', title: 'Loops to Arrangement', icon: Layers3 },
                { id: 'library', title: 'Sounds', icon: FolderOpen },
                { id: 'history', title: 'History', icon: History },
              ] as const
            ).map(({ id, title, icon: Icon }) => (
              <button key={id} className={tab === id ? 'active' : ''} onClick={() => navigate(id)}>
                <Icon size={15} />
                {title}
                {id === 'history' && snapshot.tasks.length > 0 && (
                  <span className="nav-count">{snapshot.tasks.length}</span>
                )}
              </button>
            ))}
          </div>
          <div
            className="nav-more"
            onKeyDown={(e) => {
              if (e.key === 'Escape' && moreMenu) {
                setMoreMenu(false);
                (e.currentTarget.querySelector('button') as HTMLButtonElement | null)?.focus();
              }
            }}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMoreMenu(false);
            }}
          >
            <button
              className={['audio', 'brain', 'connection'].includes(tab) ? 'active' : ''}
              aria-haspopup="menu"
              aria-expanded={moreMenu}
              onClick={() => setMoreMenu(!moreMenu)}
            >
              <MoreHorizontal size={15} />
              More
            </button>
            {moreMenu && (
              <div className="nav-menu" role="menu" aria-label="More views">
                {(
                  [
                    { id: 'audio', title: 'Audio', icon: Waves },
                    { id: 'brain', title: 'Production knowledge', icon: BookOpen },
                    { id: 'connection', title: 'Ableton connection', icon: Radio },
                  ] as const
                ).map(({ id, title, icon: Icon }) => (
                  <button key={id} role="menuitem" onClick={() => navigate(id)}>
                    <Icon size={14} />
                    {title}
                  </button>
                ))}
              </div>
            )}
          </div>
        </nav>
      )}
      {(error || notice) && (
        <div
          className={`message-bar ${error ? 'error' : 'notice'}`}
          role={error ? 'alert' : 'status'}
        >
          <span>{error ?? notice}</span>
          <button
            className="icon-button"
            aria-label="Dismiss message"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
      <main>
        {tab === 'studio' && (
          <div className="studio-layout">
            <section className="musical-workspace">
              <div className="workspace-heading">
                <h1>Loops to Arrangement</h1>
                <div className="tempo">
                  <strong>{session.tempo}</strong>
                  <span>
                    BPM <span className="dim">·</span> {session.meter.numerator}/
                    {session.meter.denominator}
                  </span>
                </div>
              </div>
              <div className={`host-mode-strip ${isNative ? 'native' : ''}`}>
                <div>
                  <Radio size={14} />
                  <strong>{isNative ? 'Ableton' : 'Demo project'}</strong>
                  <span>
                    {isNative
                      ? session.name
                      : 'A built-in practice loop. Ableton is not changed in the demo.'}
                  </span>
                </div>
                <button
                  className="text-button"
                  disabled={!!busy || liveBusy}
                  onClick={() => void changeMode(isNative ? 'fixture' : 'native')}
                >
                  {isNative ? 'Switch to demo' : 'Use current Live session'}
                  <ArrowUpRight size={13} />
                </button>
              </div>
              <div className="range-strip">
                <div>
                  <span className="range-dot source" />
                  <span>Source</span>
                  <strong>{rangeSummary(source)}</strong>
                  <small>
                    {selectedTrackNames.length
                      ? selectedTrackNames.length <= 4
                        ? selectedTrackNames.join(', ')
                        : `${selectedTrackNames.slice(0, 3).join(', ')} +${selectedTrackNames.length - 3}`
                      : isNative
                        ? 'No tracks selected yet'
                        : ''}
                  </small>
                </div>
                <ArrowUpRight size={18} className="dim" />
                <div>
                  <span className="range-dot destination" />
                  <span>Destination</span>
                  <strong>{rangeSummary(destination)}</strong>
                </div>
              </div>
              <MusicalCanvas
                session={session}
                plan={plan && (!task || task.status === 'planned') ? plan : null}
                source={source}
                destination={destination}
                playing={audio.playing}
                player={audio.player}
                playRange={playRange}
                forceFallback={fallback}
                focusTrackIds={isNative ? scopeTrackIds : undefined}
              />
              <div className="canvas-legend">
                <span>
                  <i className="legend-current" />
                  Existing clips
                </span>
                <span>
                  <i className="legend-proposed" />
                  Proposed copies
                </span>
                <span className="legend-protection">
                  <ShieldCheck size={13} />
                  {isNative
                    ? `Original clips stay in place${session.tracks.length - scopeTrackIds.length > 0 ? ` · ${session.tracks.length - scopeTrackIds.length} other tracks unchanged` : ''}`
                    : 'Source, sounds and timing stay unchanged'}
                </span>
              </div>
              {isNative ? (
                <section className="audition-panel native-audition" aria-label="Play in Ableton">
                  <div className="transport">
                    <div className="audition-buttons">
                      <button
                        disabled={!!busy || liveBusy || !session.capabilities.audition}
                        onClick={() => void audition('source')}
                      >
                        <Play size={12} />
                        Play original
                      </button>
                      <button
                        className="candidate-button"
                        disabled={
                          !canAudition || !!busy || liveBusy || !session.capabilities.audition
                        }
                        onClick={() => void audition('candidate')}
                      >
                        <Play size={12} />
                        Play arrangement
                      </button>
                      <button
                        aria-label="Stop Live playback"
                        title="Stop Live playback"
                        disabled={!!busy || !liveBusy}
                        onClick={() =>
                          void execute('native-stop', async () => {
                            nativeAuditionTask.current = null;
                            setNativePlayback(await nativeStop());
                          })
                        }
                      >
                        <Square size={12} />
                      </button>
                    </div>
                    <span className="quiet" role="status">
                      {liveBusy
                        ? nativePlayback?.starting || nativePlayback?.transportPlaying === false
                          ? 'Starting in Live'
                          : 'Playing in Live'
                        : nativePlayback?.kind === 'source-preview'
                          ? nativeSourcePlaybackNote(nativePlayback)
                          : nativePlayback?.completed
                            ? 'Playback completed. Listening and acceptance remain your decision.'
                            : (nativePlayback?.message ??
                              'Plays through Live’s own output. Playback starts only when you ask.')}
                    </span>
                  </div>
                  {!canAudition && (
                    <p className="quiet">
                      Play arrangement becomes available after Apply. Play original needs the
                      authorized saved copy and a stopped transport.
                      {needsAuthorization && (
                        <>
                          {' '}
                          <button
                            className="text-button inline"
                            disabled={!!busy || liveBusy}
                            onClick={() => void authorizeCopy()}
                          >
                            Authorize this saved copy
                          </button>
                        </>
                      )}
                    </p>
                  )}
                </section>
              ) : (
                <section className="audition-panel" aria-label="Play the demo">
                  <Waveform audio={audio.prepared} playing={audio.playing} player={audio.player} />
                  <div className="transport">
                    <div className="audition-buttons">
                      <button
                        onClick={() => void audition('source')}
                        disabled={audio.busy || !!busy}
                      >
                        <Play size={12} fill="currentColor" />
                        Play original
                      </button>
                      <button
                        className="candidate-button"
                        onClick={() => void audition('candidate')}
                        disabled={!canAudition || audio.busy || !!busy}
                      >
                        <Play size={12} fill="currentColor" />
                        Play arrangement
                      </button>
                      <button
                        aria-label="Stop playback"
                        title="Stop playback"
                        onClick={() => stopAudio()}
                        disabled={!audio.playing}
                      >
                        <Square size={12} fill="currentColor" />
                      </button>
                    </div>
                    <div className="volume">
                      <Volume2 size={13} />
                      <input
                        aria-label="Playback volume"
                        type="range"
                        min="0"
                        max="60"
                        value={volume}
                        onChange={(e) => {
                          setVolume(Number(e.target.value));
                          audio.player.setVolume(Number(e.target.value) / 100);
                        }}
                      />
                    </div>
                    <span className="quiet">
                      {audio.busy
                        ? 'Preparing audio…'
                        : audio.prepared
                          ? `${audio.prepared.name} · ${time(audio.prepared.analysis.durationSeconds)} · ${audio.prepared.analysis.sampleRate / 1000} kHz`
                          : 'Demo audio is rendered locally when you press play.'}
                    </span>
                  </div>
                  {audio.error && (
                    <p className="inline-error" role="alert">
                      {audio.error}
                    </p>
                  )}
                </section>
              )}
            </section>
            <aside className="assistant-panel" aria-label="Arrangement setup">
              {!plan && !requestResult && (
                <>
                  <section className="setup-block" aria-label="Working region">
                    <div className="block-heading">
                      <strong>Working region</strong>
                      {isNative && (
                        <div className="block-actions">
                          {session.native?.selection?.loopStartBeat !== null &&
                            session.native?.selection?.loopStartBeat !== undefined && (
                              <button
                                className="text-button"
                                disabled={!!busy || liveBusy}
                                title="Reads the Arrangement loop brace from Live. It does not read the highlighted selection."
                                onClick={() => void useLoopRange()}
                              >
                                Use Ableton loop range
                              </button>
                            )}
                          <button
                            className="text-button"
                            disabled={!!busy || liveBusy}
                            onClick={() => void execute('observe', refresh)}
                          >
                            Read project
                          </button>
                        </div>
                      )}
                    </div>
                    <p className="block-summary">
                      {material?.summary ?? rangeSummary(intent.source)}
                    </p>
                    {startingContext && material && !material.empty && (
                      <p className="quiet context-line" data-testid="context-line">
                        Looks like: {describeContextLine(startingContext)}.
                      </p>
                    )}
                    {!plan && !requestResult && !language.trim() && startingSteps.length > 0 && (
                      <div className="next-steps" data-testid="next-steps">
                        {startingSteps.map((step) => (
                          <button
                            key={step.id}
                            type="button"
                            className={`next-step ${step.kind}`}
                            disabled={!!busy || liveBusy}
                            title={step.reason}
                            onClick={() => void takeStep(step)}
                          >
                            {step.title}
                          </button>
                        ))}
                      </div>
                    )}
                    {sourceOrigin &&
                      sourceOrigin.range.start === intent.source.start &&
                      sourceOrigin.range.end === intent.source.end && (
                        <p className="quiet">
                          From the Live loop brace. {rangeDetail(sourceOrigin.range)}.
                        </p>
                      )}
                    {material && !material.empty && (
                      <details
                        className="region-tracks"
                        open={regionOpen}
                        onToggle={(e) => setRegionOpen((e.target as HTMLDetailsElement).open)}
                      >
                        <summary>
                          {includedTrackIds.length} of {material.contributorIds.length}{' '}
                          {material.contributorIds.length === 1 ? 'track' : 'tracks'} included
                          {material.unsupported.length
                            ? ` · ${material.unsupported.length} not yet supported`
                            : ''}
                          {material.partial.length
                            ? ` · ${material.partial.length} ${material.partial.length === 1 ? 'clip crosses' : 'clips cross'} the range`
                            : ''}
                        </summary>
                        <ul className="region-track-list">
                          {regionTracks.map((t) => {
                            const included = includedTrackIds.includes(t.trackId);
                            const eligible = t.contributes && t.copyable === 'complete';
                            return (
                              <li
                                key={t.trackId}
                                className={included ? 'included' : eligible ? '' : 'blocked'}
                              >
                                <label>
                                  <input
                                    type="checkbox"
                                    aria-label={`Include ${t.name}`}
                                    checked={included}
                                    disabled={!eligible || !!busy || liveBusy}
                                    onChange={(e) => toggleExclude(t.trackId, e.target.checked)}
                                  />
                                  <span className="region-track-name">{t.name}</span>
                                </label>
                                <span className="region-track-role">
                                  {t.role.role === 'unknown'
                                    ? 'Part not inferred'
                                    : `${confidenceLabels[t.role.confidence]} ${roleLabels[t.role.role]}`.trim()}
                                  {t.role.mixedDrums ? ' · may include the kick' : ''}
                                </span>
                                <span className="region-track-state">
                                  {t.clips.some((c) => c.kind === 'audio') ? 'Audio · ' : ''}
                                  {trackState(t)}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                        {material.dependencies.length > 0 && (
                          <p className="quiet">
                            {list(material.dependencies.map((d) => d.name))} drive other tracks and
                            stay in every repeat when included.
                          </p>
                        )}
                        <p className="quiet">
                          Parts are inferred from names, instruments and notes. They only matter
                          when a layer should enter or leave; an unchanged copy needs none of them.
                        </p>
                      </details>
                    )}
                    {material?.empty && (
                      <p className="quiet">
                        No clips in this range. Move the loop brace or change the source bars under
                        More options.
                      </p>
                    )}
                  </section>
                  <section className="setup-block" aria-label="Goal">
                    <label className="block-heading" htmlFor="direction">
                      <strong>What should happen?</strong>
                    </label>
                    <textarea
                      id="direction"
                      className="goal-field"
                      placeholder="Leave empty to repeat this region unchanged, or say what you want: Make a 16 bar intro · Repeat 4 times with the hats after the first pass"
                      rows={2}
                      maxLength={2000}
                      value={language}
                      onChange={(e) => {
                        invalidatePending();
                        setLanguage(e.target.value);
                        setRequestResult(null);
                        setActivePlanId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          void preview();
                        }
                      }}
                    />
                    <div className="scope-grid destination-grid">
                      <label>
                        Destination start
                        <input
                          type="number"
                          min="1"
                          max="2048"
                          step="0.25"
                          aria-label="Destination start bar"
                          value={num(bar(displayDestination.start))}
                          onChange={(e) =>
                            updateLengths('destinationStart', Number(e.target.value))
                          }
                        />
                        <small>bar</small>
                      </label>
                      <label>
                        Destination length
                        <input
                          type="number"
                          min="1"
                          max="128"
                          step="0.25"
                          aria-label="Destination length in bars"
                          value={num(bars(displayDestination))}
                          onChange={(e) => updateLengths('destinationBars', Number(e.target.value))}
                        />
                        <small>bars</small>
                      </label>
                    </div>
                    <p className="quiet destination-summary">
                      <span className="range-dot destination" />
                      Goes to {rangeSummary(displayDestination)}
                      {isNative && !destinationEdited ? ' · after the existing material' : ''}
                    </p>
                  </section>
                  {intent.workflow !== 'automation' && (
                    <DrumControl
                      session={session}
                      intent={{ ...intent, trackIds: scopeTrackIds }}
                      confirmedTrackIds={confirmedDrumTrackIds}
                      disabled={!!busy || liveBusy}
                      onConfirmedChange={setConfirmedDrumTrackIds}
                      onIntentChange={(next) =>
                        updateIntent({ ...intent, variations: next.variations })
                      }
                    />
                  )}
                  {intent.workflow === 'automation' && intent.automation && (
                    <div className="automation-controls">
                      <p className="field-label">Demo pad filter</p>
                      <label>
                        Starts at {Math.round(intent.automation.from * 100)}%
                        <input
                          type="range"
                          aria-label="Filter start"
                          min="0"
                          max="100"
                          value={intent.automation.from * 100}
                          onChange={(e) =>
                            updateIntent({
                              ...intent,
                              automation: {
                                ...intent.automation!,
                                from: Number(e.target.value) / 100,
                              },
                            })
                          }
                        />
                      </label>
                      <label>
                        Opens to {Math.round(intent.automation.to * 100)}%
                        <input
                          type="range"
                          aria-label="Filter end"
                          min="0"
                          max="100"
                          value={intent.automation.to * 100}
                          onChange={(e) =>
                            updateIntent({
                              ...intent,
                              automation: {
                                ...intent.automation!,
                                to: Number(e.target.value) / 100,
                              },
                            })
                          }
                        />
                      </label>
                      <p className="quiet">
                        Only the demo pad filter changes. It resets to 100% at the end of the range.
                      </p>
                    </div>
                  )}
                  <button
                    className="primary-button"
                    disabled={!!busy}
                    onClick={() => void preview()}
                  >
                    {busy === 'plan' ? (
                      <LoaderCircle className="spin" size={15} />
                    ) : (
                      <Sparkles size={15} />
                    )}
                    Preview arrangement
                    <ArrowUpRight size={15} />
                  </button>
                  <p className="composer-note">
                    {provider?.route === 'assistant' &&
                    provider.assistant.installed &&
                    provider.assistant.login === 'logged_in'
                      ? 'Wording goes to the official Claude Code client on this Mac with your own sign-in, through TRAX’s tools only; the plan is still checked locally.'
                      : provider?.route === 'local-model' && provider.local.installed
                        ? 'Wording is interpreted by the on-device model; nothing leaves this Mac. The plan is still checked locally.'
                        : provider?.route === 'anthropic' &&
                            (provider.state === 'verified' || provider.state === 'ready_untested')
                          ? `Wording is interpreted by ${provider.model} within the approved limits; the plan itself is still checked locally.`
                          : 'Wording is interpreted locally, without a model. Unclear wording asks one question instead of guessing.'}
                  </p>
                  <details className="more-options">
                    <summary>More options</summary>
                    <label className="field-label" htmlFor="workflow">
                      Arrangement goal
                    </label>
                    <div className="select-wrap">
                      <select
                        id="workflow"
                        value={intent.workflow}
                        onChange={(e) => setGoal(e.target.value as Workflow)}
                      >
                        <option value="develop">{goals.develop}</option>
                        <option value="intro">{goals.intro}</option>
                        <option value="outro">{goals.outro}</option>
                        <option value="contrast">{goals.contrast}</option>
                        {intent.workflow === 'automation' && (
                          <option value="automation">{goals.automation}</option>
                        )}
                      </select>
                      <ChevronDown size={14} />
                    </div>
                    <p className="field-label">Source bars</p>
                    <div className="scope-grid">
                      <label>
                        Source start
                        <input
                          type="number"
                          min="1"
                          max="2048"
                          step="0.25"
                          aria-label="Source start bar"
                          value={num(bar(intent.source.start))}
                          onChange={(e) => updateLengths('sourceStart', Number(e.target.value))}
                        />
                        <small>bar</small>
                      </label>
                      <label>
                        Source length
                        <input
                          type="number"
                          min="1"
                          max="128"
                          step="0.25"
                          aria-label="Source length in bars"
                          value={num(bars(intent.source))}
                          onChange={(e) => updateLengths('sourceBars', Number(e.target.value))}
                        />
                        <small>bars</small>
                      </label>
                    </div>
                    <p className="quiet">
                      Source: {rangeDetail(intent.source)}. Destination:{' '}
                      {rangeDetail(displayDestination)}.
                    </p>
                    {isNative && (
                      <p className="quiet">
                        Reading Live’s highlighted Arrangement selection is not verified through the
                        bridge. Use the loop brace or set the bars here.
                      </p>
                    )}
                    {intent.workflow !== 'automation' && scopeTrackIds.length > 0 && (
                      <>
                        <p className="field-label" id="sections-label">
                          Sections
                        </p>
                        <div className="select-wrap">
                          <select
                            id="sections-preset"
                            aria-labelledby="sections-label"
                            disabled={!!busy || liveBusy}
                            value={sections ? sections.map((s) => s.kind).join('+') : 'single'}
                            onChange={(e) => {
                              const preset = sectionPresets.find((p) => p.id === e.target.value);
                              setSections(
                                preset ? preset.sections.map((k) => ({ kind: k })) : null,
                              );
                              invalidatePending();
                              setIntent({ ...intent, variations: [] });
                              setActivePlanId(null);
                              setRequestResult(null);
                            }}
                          >
                            <option value="single">One passage (as above)</option>
                            {sectionPresets.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                          <ChevronDown size={14} />
                        </div>
                        {sections && (
                          <div className="scope-grid section-grid">
                            {sections.map((s, i) => (
                              <label key={`${s.kind}-${i}`}>
                                {sectionNames[s.kind]}
                                <input
                                  type="number"
                                  min={bars(intent.source)}
                                  max="128"
                                  step={bars(intent.source)}
                                  aria-label={`${sectionNames[s.kind]} length in bars`}
                                  value={s.bars ?? bars(intent.source) * 2}
                                  onChange={(e) => {
                                    const next = sections.map((x, j) =>
                                      j === i ? { ...x, bars: Number(e.target.value) } : x,
                                    );
                                    invalidatePending();
                                    setSections(next);
                                    setActivePlanId(null);
                                    setRequestResult(null);
                                  }}
                                />
                                <small>bars</small>
                              </label>
                            ))}
                          </div>
                        )}
                        {sections && (
                          <p className="quiet">
                            Each section is whole repeats of the source; the same rules decide what
                            enters or leaves in each one. Preview shows the sections in order.
                          </p>
                        )}
                        <p className="field-label">Per-track entry</p>
                        <div className="layer-entries">
                          {session.tracks
                            .filter((track) => scopeTrackIds.includes(track.id))
                            .map((track) => (
                              <label key={track.id}>
                                <span>{track.name}</span>
                                <select
                                  aria-label={`Layer entry for ${track.name}`}
                                  disabled={
                                    !!busy ||
                                    liveBusy ||
                                    intent.protectedTrackIds.includes(track.id)
                                  }
                                  value={layerEntryValue(track.id)}
                                  onChange={(e) => setLayerEntry(track.id, e.target.value)}
                                >
                                  <option value="auto">Let TRAX decide</option>
                                  <option value="all">Every pass (keep)</option>
                                  <option value="second">After the first pass</option>
                                  <option value="exit">Leave out the final pass</option>
                                  <option value="none">Leave out entirely</option>
                                  <option value="custom" disabled>
                                    Custom
                                  </option>
                                </select>
                              </label>
                            ))}
                        </div>
                        {intent.protectedTrackIds.length > 0 && (
                          <p className="quiet">
                            Protected in this task: {list(intent.protectedTrackIds.map(trackName))}.
                            Their patterns and sounds are never changed.
                          </p>
                        )}
                      </>
                    )}
                    {nextMoves.length > 0 && (
                      <details className="next-moves">
                        <summary>Explore a next move</summary>
                        <p>Optional layer choices from this source. Select one, then preview.</p>
                        {nextMoves.map((move) => (
                          <button
                            className="next-move"
                            key={move.id}
                            disabled={!!busy}
                            onClick={() => {
                              updateIntent(move.intent);
                              setNotice(
                                'Layer choice selected. Preview to review the exact scope.',
                              );
                            }}
                          >
                            <strong>{move.title}</strong>
                            <span>{move.reason}</span>
                            {move.evidenceIds.length > 0 && (
                              <small>Teaching context: {move.evidenceIds.join(', ')}</small>
                            )}
                          </button>
                        ))}
                      </details>
                    )}
                    {isNative && (
                      <details className="native-limits">
                        <summary>Supported scope and limits</summary>
                        <p>
                          Complete MIDI and audio clips on existing tracks are copied to an empty
                          destination. Preview checks the selection before any change. Audio capture
                          is unavailable.
                        </p>
                        {session.capabilities.limitations.map((limit) => (
                          <p key={limit}>{limit}</p>
                        ))}
                      </details>
                    )}
                  </details>
                </>
              )}
              {!plan && requestResult && (
                <div className="proposal" data-testid="proposal">
                  <div className="proposal-tag needs-attention">
                    <CircleHelp size={13} /> One thing to resolve
                  </div>
                  <h3>
                    {requestResult.question
                      ? 'A quick question'
                      : requestResult.interpretation.status === 'unsupported'
                        ? 'No plan from this wording'
                        : 'Before previewing'}
                  </h3>
                  <p role="alert">
                    {requestResult.question ??
                      requestResult.interpretation.explanation ??
                      'Nothing could be proposed from this region.'}
                  </p>
                  {requestResult.interpretation.status !== 'not_needed' &&
                    requestResult.question && (
                      <p className="quiet">
                        {requestResult.interpretation.explanation} Answer by changing the goal
                        wording, the Drums control, or a per-track entry under More options.
                      </p>
                    )}
                  {requestResult.nextSteps && requestResult.nextSteps.length > 0 && (
                    <div className="next-steps" data-testid="request-next-steps">
                      {requestResult.nextSteps.map((step) => (
                        <button
                          key={step.id}
                          type="button"
                          className={`next-step ${step.kind}`}
                          disabled={!!busy}
                          title={step.reason}
                          onClick={() => void takeStep(step)}
                        >
                          {step.title}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="proposal-actions">
                    <button
                      className="secondary-button"
                      disabled={!!busy}
                      onClick={() => setRequestResult(null)}
                    >
                      Change setup
                    </button>
                  </div>
                </div>
              )}
              {plan && planDescription && (
                <div className="proposal" data-testid="proposal">
                  <div
                    className={`proposal-tag ${plan.status === 'ready' ? '' : 'needs-attention'}`}
                  >
                    {plan.status === 'ready' ? <ShieldCheck size={13} /> : <CircleHelp size={13} />}{' '}
                    {task && task.status !== 'planned'
                      ? (statusLabels[task.status] ?? task.status)
                      : plan.status === 'ready'
                        ? 'Ready to apply'
                        : 'One thing to resolve'}
                  </div>
                  <h3>{planDescription.title}</h3>
                  {planDescription.sentences.length > 0 && (
                    <p>{planDescription.sentences.join(' ')}</p>
                  )}
                  {planDescription.trackNames.length > 0 && (
                    <p className="quiet">Destination: {rangeDetail(plan.intent.destination)}.</p>
                  )}
                  {plan.sections && plan.sections.length > 0 && (
                    <ol className="section-list" aria-label="Sections">
                      {plan.sections.map((s) => {
                        const changes = s.decisions.filter(
                          (d) => d.choice !== 'keep' || d.overriddenBy,
                        );
                        return (
                          <li key={`${s.kind}-${s.range.start}`}>
                            <strong>{s.label}</strong>
                            <span className="quiet">
                              {' '}
                              · bars {num(bar(s.range.start))}–{num(bar(s.range.end))} · {s.passes}{' '}
                              {s.passes === 1 ? 'repeat' : 'repeats'}
                            </span>
                            {changes.length > 0 && (
                              <span className="section-changes">
                                {changes
                                  .map((d) =>
                                    d.reason.replace(/^[^:]+: /, '').replace(/\.[^.]*$/, ''),
                                  )
                                  .join('. ')}
                                .
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {plan.decisions &&
                    plan.sections &&
                    plan.sections.length > 0 &&
                    plan.decisions.some((d) => d.reason.startsWith('Your choice')) && (
                      <ul className="decision-list" aria-label="Whole-arrangement choices">
                        {plan.decisions
                          .filter((d) => d.reason.startsWith('Your choice'))
                          .map((d, i) => (
                            <li key={`${d.trackId}-choice-${i}`}>{d.reason}</li>
                          ))}
                      </ul>
                    )}
                  {plan.decisions &&
                    !plan.sections?.length &&
                    plan.decisions.some((d) => d.patternIds.length || d.overriddenBy) && (
                      <ul className="decision-list">
                        {plan.decisions
                          .filter((d) => d.patternIds.length || d.overriddenBy)
                          .map((d, i) => (
                            <li key={`${d.trackId}-${i}`}>{d.reason}</li>
                          ))}
                      </ul>
                    )}
                  {requestResult && requestResult.scope.excluded.length > 0 && (
                    <div className="excluded-note" role="note">
                      <strong>This is a partial copy.</strong> Left out:{' '}
                      {requestResult.scope.excluded
                        .map((e) => `${e.name} (${e.reason.replace(/\.$/, '')})`)
                        .join(' · ')}
                      . Their material stays untouched in the source; the new section will not
                      contain it. Arrangement automation is never copied by this operation.
                    </div>
                  )}
                  {plan.status === 'ready' &&
                    (!task || task.status === 'planned') &&
                    requestResult?.suggestedRegion &&
                    requestResult.scope.excluded.some((e) => /crosses/i.test(e.reason)) && (
                      <button
                        className="text-button"
                        disabled={!!busy || liveBusy}
                        onClick={() =>
                          void resolve({
                            kind: 'set_source_range',
                            range: requestResult.suggestedRegion!,
                            label: `Extend the source to bars ${requestResult.suggestedRegion!.start / 4 + 1} to ${requestResult.suggestedRegion!.end / 4 + 1} so the crossing clips fit`,
                          })
                        }
                      >
                        Extend the source to bars {requestResult.suggestedRegion.start / 4 + 1} to{' '}
                        {requestResult.suggestedRegion.end / 4 + 1} so the crossing clips fit
                        <ArrowUpRight size={13} />
                      </button>
                    )}
                  {requestResult && modeLabels[requestResult.interpretation.mode] && (
                    <p className="quiet">{modeLabels[requestResult.interpretation.mode]}</p>
                  )}
                  {requestResult &&
                    requestResult.interpretation.status === 'unsupported' &&
                    requestResult.interpretation.explanation && (
                      <p className="quiet">{requestResult.interpretation.explanation}</p>
                    )}
                  {plan.reasons.length > 0 && (
                    <div className="preflight-reasons" role="alert">
                      {plan.reasons.map((r) => (
                        <p key={r}>{r}</p>
                      ))}
                    </div>
                  )}
                  {plan.status !== 'ready' && plan.resolutions && plan.resolutions.length > 0 && (
                    <div className="resolutions">
                      {plan.resolutions.map((resolution) => (
                        <button
                          key={resolution.label}
                          className="secondary-button"
                          disabled={!!busy || liveBusy}
                          onClick={() => void resolve(resolution)}
                        >
                          {resolution.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {plan.status !== 'ready' &&
                    plan.resolutions?.map((resolution) =>
                      resolution.kind === 'repeat_unchanged' ? (
                        <p
                          className="quiet"
                          key="repeat-explanation"
                          data-testid="repeat-resolution-explanation"
                        >
                          {resolution.explanation}
                        </p>
                      ) : null,
                    )}
                  {(!task || task.status === 'planned') && (
                    <div className="proposal-actions">
                      {plan.status === 'ready' && needsAuthorization ? (
                        <button
                          className="primary-button"
                          disabled={!!busy || liveBusy}
                          onClick={() => void authorizeCopy()}
                        >
                          <ShieldCheck size={16} />
                          Authorize this saved copy
                        </button>
                      ) : (
                        <button
                          className="primary-button"
                          disabled={plan.status !== 'ready' || !!busy || liveBusy}
                          onClick={() => void execute('apply', () => host.apply(plan.id))}
                          title={
                            requestResult && requestResult.scope.excluded.length > 0
                              ? `Applies without ${list(requestResult.scope.excluded.map((e) => e.name))}. Those parts stay as they are.`
                              : undefined
                          }
                        >
                          <Plus size={16} />
                          {isNative ? 'Apply to Ableton' : 'Apply to demo project'}
                          {requestResult && requestResult.scope.excluded.length > 0
                            ? ` without ${requestResult.scope.excluded.length} ${requestResult.scope.excluded.length === 1 ? 'track' : 'tracks'}`
                            : ''}
                          <span>
                            {plan.intent.workflow === 'automation'
                              ? `${plan.operations.length} ${plan.operations.length === 1 ? 'curve' : 'curves'}`
                              : `${plan.operations.length} ${plan.operations.length === 1 ? 'clip' : 'clips'}`}
                          </span>
                        </button>
                      )}
                      <button
                        className="secondary-button"
                        disabled={!!busy}
                        onClick={() => {
                          setActivePlanId(null);
                          setRequestResult(null);
                        }}
                      >
                        Change setup
                      </button>
                    </div>
                  )}
                  {(!task || task.status === 'planned') &&
                    plan.status === 'ready' &&
                    needsAuthorization && (
                      <p className="quiet">
                        Apply works only on the saved copy you authorize. Choose the open copy in
                        the dialog; Preview never changes Live.
                      </p>
                    )}
                  {task && task.status !== 'planned' && (
                    <>
                      <div
                        className={`result-status ${task.verification?.passed && ['verified', 'auditioned', 'kept'].includes(task.status) ? 'verified' : ''}`}
                      >
                        <ShieldCheck size={16} />
                        <div>
                          <strong>{statusLabels[task.status]}</strong>
                          <span>
                            {task.error ??
                              (task.status === 'partial_failure'
                                ? 'The change was only partly applied. Review the result or revert the task-owned part.'
                                : task.status === 'restored'
                                  ? 'The clips this change added were removed. Everything else was checked unchanged.'
                                  : task.verification?.passed
                                    ? 'The added clips and the original material were checked.'
                                    : `${task.nextOperation} of ${plan.operations.length} clips recorded`)}
                          </span>
                        </div>
                      </div>
                      {['applying', 'stopping', 'verifying'].includes(task.status) && (
                        <button
                          className="secondary-button"
                          onClick={() => void execute('stop', () => host.stop(task.id))}
                        >
                          <Square size={13} />
                          Stop further edits
                        </button>
                      )}
                      {canAudition && (
                        <button
                          className="primary-button"
                          disabled={
                            audio.busy ||
                            !!busy ||
                            liveBusy ||
                            (isNative && !session.capabilities.audition)
                          }
                          onClick={() => void audition('candidate')}
                        >
                          <Play size={16} />
                          Play arrangement
                        </button>
                      )}
                      <div className="result-actions">
                        {canKeep && (
                          <button
                            className="keep-button"
                            disabled={!!busy || liveBusy}
                            onClick={() => void execute('keep', () => host.keep(task.id))}
                          >
                            <Check size={14} />
                            Keep
                          </button>
                        )}
                        {canRestore && (
                          <button
                            className="secondary-button"
                            disabled={!!busy || liveBusy}
                            onClick={() => void restoreTask(task.id)}
                          >
                            <RotateCcw size={14} />
                            Revert this change
                          </button>
                        )}
                        {['stopped', 'unknown_completion'].includes(task.status) && (
                          <button
                            className="secondary-button"
                            disabled={!!busy || liveBusy}
                            onClick={() => void execute('apply', () => host.apply(plan.id))}
                          >
                            Reconcile / retry
                          </button>
                        )}
                      </div>
                      {['kept', 'restored'].includes(task.status) && (
                        <button className="text-button next-task" onClick={newTask}>
                          <Plus size={13} />
                          Start another arrangement
                        </button>
                      )}
                      {task.producerVerdict === 'pending' &&
                        ['verified', 'auditioned'].includes(task.status) && (
                          <p className="verdict-note">
                            {task.status === 'auditioned'
                              ? 'Playback of the arrangement completed. Keep it, or revert this change.'
                              : 'Play the arrangement, then keep it or revert this change. Nothing is kept for you.'}
                          </p>
                        )}
                      {!isNative && canAudition && plan.intent.workflow !== 'automation' && (
                        <button
                          className="text-button"
                          disabled={!!busy || audio.playing}
                          onClick={shapeFilter}
                        >
                          Shape the demo pad filter
                          <ArrowUpRight size={13} />
                        </button>
                      )}
                    </>
                  )}
                  <details className="proposal-details">
                    <summary>Details</summary>
                    <ul className="change-list">
                      {plan.expectedEffects.map((effect, i) => (
                        <li key={i}>
                          <Check size={13} />
                          <span>{effect}</span>
                        </li>
                      ))}
                    </ul>
                    {plan.warnings.length > 0 && (
                      <details className="warnings">
                        <summary>
                          {plan.warnings.length} scope{' '}
                          {plan.warnings.length === 1 ? 'note' : 'notes'}
                        </summary>
                        {plan.warnings.map((w) => (
                          <p key={w}>{w}</p>
                        ))}
                      </details>
                    )}
                    {plan.musicalBrief && (
                      <div className="musical-brief">
                        <p className="field-label">Musical purpose</p>
                        <p>{plan.musicalBrief.mechanism}</p>
                        <details>
                          <summary>What to listen for</summary>
                          {plan.musicalBrief.auditionQuestions.map((q) => (
                            <p key={q}>{q}</p>
                          ))}
                          <p className="quiet">{plan.musicalBrief.context}</p>
                        </details>
                        <details>
                          <summary>{plan.musicalBrief.teaching.length} teaching examples</summary>
                          {plan.musicalBrief.teaching.map((e) => (
                            <article key={e.id}>
                              <strong>{e.title}</strong>
                              <p>{e.reason}</p>
                              {e.citations.map((c, i) => (
                                <p className="source-locator" key={i}>
                                  {c.sourceId} · {c.locator}
                                </p>
                              ))}
                            </article>
                          ))}
                          {plan.musicalBrief.referenceClaims.map((c) => (
                            <article key={c.id}>
                              <strong>Brain claim for review</strong>
                              <p>{c.claim}</p>
                              <p>{c.reconciliation}</p>
                            </article>
                          ))}
                        </details>
                      </div>
                    )}
                    <button
                      className="guidance-toggle"
                      onClick={() => setDetails(!details)}
                      aria-expanded={details}
                    >
                      <Sparkles size={13} />
                      {plan.guidance.length} guidance records used
                      <ChevronDown size={13} />
                    </button>
                    {details && (
                      <div className="guidance-list">
                        {plan.guidance.map((g) => (
                          <article key={g.patternId}>
                            <strong>{g.title}</strong>
                            <p>{g.reason}</p>
                            <code>{g.sourceIds.join(' · ')}</code>
                            <small>
                              {g.evidenceKind.replaceAll('_', ' ')} · {g.patternId}
                            </small>
                            {g.exceptions.length > 0 && (
                              <details>
                                <summary>Context and exceptions</summary>
                                {g.exceptions.map((ex) => (
                                  <p key={ex}>{ex}</p>
                                ))}
                              </details>
                            )}
                          </article>
                        ))}
                      </div>
                    )}
                  </details>
                </div>
              )}
            </aside>
          </div>
        )}
        {tab === 'audio' && (
          <section className="full-view audio-view">
            <div className="section-heading">
              <h1>Audio</h1>
              <button
                className="primary-button"
                onClick={() => void importAudio()}
                disabled={!!busy || audio.busy || liveBusy}
              >
                <Upload size={16} />
                Import WAV
              </button>
            </div>
            <div className="audio-main">
              <div className="audio-title">
                <span className="file-icon">
                  <AudioLines size={24} />
                </span>
                <div>
                  <h2>{audio.prepared?.name ?? 'No audio loaded'}</h2>
                  <p>
                    {audio.prepared?.target === 'import'
                      ? 'Imported WAV · not linked to the Ableton session'
                      : audio.prepared
                        ? 'Demo audio rendered from the current clips'
                        : isNative
                          ? 'Live audio is not captured. An imported WAV is not linked to this task.'
                          : 'Import a local WAV or prepare the demo audio.'}
                  </p>
                </div>
              </div>
              <Waveform audio={audio.prepared} playing={audio.playing} player={audio.player} />
              <div className="audio-controls">
                <button
                  className="primary-button"
                  disabled={!audio.prepared || audio.busy || liveBusy}
                  onClick={() => (audio.playing ? stopAudio() : void audio.play())}
                >
                  {audio.playing ? <Square size={15} /> : <Play size={15} />}{' '}
                  {audio.playing ? 'Stop playback' : 'Play audio'}
                </button>
                {!isNative && (
                  <button
                    className="secondary-button"
                    disabled={audio.busy}
                    onClick={() => {
                      setPlayRange(intent.source);
                      void audio.prepare(session, intent.source, 'source');
                    }}
                  >
                    Prepare demo audio
                  </button>
                )}
                <span>{audio.busy ? 'Preparing audio…' : ''}</span>
              </div>
            </div>
            <div className="measurement-grid">
              {[
                {
                  label: 'Duration',
                  value: audio.prepared ? time(audio.prepared.analysis.durationSeconds) : '—',
                  unit: 'minutes : seconds',
                },
                {
                  label: 'Sample peak',
                  value: audio.prepared
                    ? (audio.prepared.analysis.samplePeakDbfs?.toFixed(1) ?? '−∞')
                    : '—',
                  unit: 'dBFS · not true peak',
                },
                {
                  label: 'Average level',
                  value: audio.prepared
                    ? (audio.prepared.analysis.rmsDbfs?.toFixed(1) ?? '−∞')
                    : '—',
                  unit: 'unweighted RMS dBFS',
                },
                {
                  label: 'Format',
                  value: audio.prepared ? `${audio.prepared.analysis.sampleRate / 1000}` : '—',
                  unit: audio.prepared
                    ? `kHz · ${audio.prepared.analysis.channelCount} channels`
                    : 'No audio loaded',
                },
              ].map((m) => (
                <article key={m.label}>
                  <span>{m.label}</span>
                  <strong>{m.value}</strong>
                  <small>{m.unit}</small>
                </article>
              ))}
            </div>
            {audio.prepared && (
              <details className="audio-truth">
                <summary>Source and method</summary>
                <p>
                  {audio.prepared.analysis.method} · {audio.prepared.association.association}
                </p>
                <p>
                  These values describe the signal, not its groove or mix quality. Imported files do
                  not show how Ableton sounds.
                </p>
                {audio.prepared.limitations.map((l) => (
                  <p key={l}>{l}</p>
                ))}
              </details>
            )}
            {audio.error && (
              <p className="inline-error" role="alert">
                {audio.error}
              </p>
            )}
          </section>
        )}
        {tab === 'brain' && <BrainView />}
        {tab === 'library' && (
          <section className="full-view">
            <div className="section-heading">
              <h1>Sounds</h1>
              <button
                className="primary-button"
                onClick={() => void chooseFolder()}
                disabled={!!busy}
              >
                <FolderOpen size={16} />
                {library ? 'Choose another folder' : 'Choose audio folder'}
              </button>
            </div>
            <CatalogView
              initialQuery={catalogQuery}
              rankContext={{
                projectSampleNames: projectSampleNames(session),
                tempo: session.tempo,
              }}
              busy={audio.busy || !!busy}
              onImport={async (file) => {
                stopAudio();
                setPlayRange(null);
                await audio.importFile(file, session);
                setTab('audio');
              }}
            />
            <h2 className="folder-heading">Folder</h2>
            {!library ? (
              <div className="empty-state">
                <FolderOpen size={42} strokeWidth={1} />
                <h2>No folder chosen</h2>
                <p>
                  Choose a folder to browse up to 300 local WAV files, four subfolder levels deep.
                  Files stay where they are.
                </p>
                <button className="secondary-button" onClick={() => void chooseFolder()}>
                  Choose a folder
                </button>
              </div>
            ) : (
              <>
                <div className="library-toolbar">
                  <strong>{library.folderName}</strong>
                  <span>
                    {library.entries.length} WAV files
                    {library.truncated ? ' · scan limit reached' : ''}
                  </span>
                  <input
                    aria-label="Search approved audio folder"
                    placeholder="Search names…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                <div className="asset-list">
                  {cards.length === 0 && <p>No matching WAV files in the selected folder.</p>}
                  {cards.map((file) => (
                    <button
                      key={file.id}
                      className="asset-item"
                      disabled={audio.busy}
                      onClick={() =>
                        void execute('import', async () => {
                          stopAudio();
                          setPlayRange(null);
                          await audio.importFile(file, session);
                          setTab('audio');
                        })
                      }
                    >
                      <AudioLines size={18} />
                      <span>
                        <strong>{file.name}</strong>
                        <small>{file.relativeName}</small>
                      </span>
                      <span>{(file.bytes / 1024 / 1024).toFixed(1)} MB</span>
                      <ChevronRight size={15} />
                    </button>
                  ))}
                </div>
                <p className="quiet">
                  Names and folder labels are metadata, not verified key or tempo. {library.skipped}{' '}
                  entries skipped.
                </p>
              </>
            )}
          </section>
        )}
        {tab === 'history' && (
          <section className="full-view">
            <div className="section-heading">
              <h1>History</h1>
              <button className="secondary-button" onClick={newTask}>
                <Plus size={15} />
                New arrangement
              </button>
            </div>
            {snapshot.tasks.length === 0 ? (
              <div className="empty-state">
                <History size={42} strokeWidth={1} />
                <h2>No changes yet</h2>
                <p>Applied changes and your Keep or Revert decisions are listed here.</p>
                <button className="secondary-button" onClick={() => navigate('studio')}>
                  Back to Loops to Arrangement
                </button>
              </div>
            ) : (
              <div className="history-list">
                {[...snapshot.tasks].reverse().map((t) => {
                  const p = snapshot.plans.find((p) => p.id === t.planId);
                  return (
                    <article key={t.id}>
                      <div className="history-icon">
                        {t.status === 'restored' ? (
                          <RotateCcw size={19} />
                        ) : t.status === 'kept' ? (
                          <Check size={19} />
                        ) : (
                          <Layers3 size={19} />
                        )}
                      </div>
                      <div className="history-content">
                        <div>
                          <h3>
                            {!p
                              ? 'Arrangement change'
                              : p.intent.workflow === 'automation'
                                ? p.title
                                : rangeSummary(p.intent.destination)}
                          </h3>
                          <span className={`history-status ${t.status}`}>
                            {statusLabels[t.status]}
                          </span>
                        </div>
                        <p>{p?.summary}</p>
                        <small>
                          {new Date(t.createdAt).toLocaleString()} ·{' '}
                          {t.receipts.filter((r) => r.status === 'applied').length} changes retained
                          ·{' '}
                          {t.producerVerdict === 'pending'
                            ? 'Decision pending'
                            : t.producerVerdict === 'kept'
                              ? 'Kept'
                              : 'Reverted'}
                        </small>
                        <details>
                          <summary>Checks and events</summary>
                          {t.verification && (
                            <p>
                              {t.verification.passed ? 'Verified' : 'Verification incomplete'}:{' '}
                              {t.verification.checks.join(' · ')}
                            </p>
                          )}
                          {t.events.map((ev, i) => (
                            <p key={i}>
                              {new Date(ev.at).toLocaleTimeString()} · {ev.message}
                            </p>
                          ))}
                        </details>
                      </div>
                      <button
                        className="text-button"
                        disabled={
                          !!busy ||
                          liveBusy ||
                          !p ||
                          p.sessionId !== session.id ||
                          p.connectionId !== session.connectionId
                        }
                        title={
                          p?.sessionId !== session.id || p?.connectionId !== session.connectionId
                            ? 'This change belongs to another Live session. Reconnect that session before acting on it.'
                            : 'Open this change'
                        }
                        onClick={() => {
                          stopAudio();
                          audio.clear();
                          setActivePlanId(t.planId);
                          setSourceOrigin(null);
                          if (p) {
                            setIntent(p.intent);
                            setConfirmedDrumTrackIds(seedConfirmations(session, p.intent));
                          }
                          navigate('studio');
                        }}
                      >
                        Open
                        <ArrowUpRight size={14} />
                      </button>
                    </article>
                  );
                })}
              </div>
            )}
            {!isNative && snapshot.tasks.length > 0 && (
              <div className="export-note">
                <Download size={16} />
                <p>Export the demo clips as a Standard MIDI file (notes and tempo only).</p>
                <button
                  className="text-button"
                  onClick={() =>
                    void execute('export', async () => {
                      const result = await host.exportFixture();
                      if (result)
                        setNotice(
                          `Exported ${result.name}. MIDI contains notes and tempo; sounds are not included.`,
                        );
                    })
                  }
                >
                  Export demo MIDI
                </button>
              </div>
            )}
          </section>
        )}
        {tab === 'connection' && (
          <section className="full-view connection-view">
            <div className="section-heading">
              <h1>Ableton connection</h1>
              <button
                className="secondary-button"
                disabled={!!busy}
                onClick={() =>
                  void execute('connection', async () => setConnection(await host.connection()))
                }
              >
                <Radio size={15} />
                Check connection
              </button>
            </div>
            <div className="connection-card">
              <div>
                <span className="proposal-tag">
                  {isNative
                    ? 'Ableton session in use'
                    : connection?.status.startsWith('live-')
                      ? 'Live connected'
                      : (connection?.status.replaceAll('-', ' ') ?? 'Checking')}
                </span>
                <h2>
                  {isNative
                    ? session.name
                    : connection?.status.startsWith('live-')
                      ? (connection.observed?.identity.savedPath?.split('/').at(-1) ??
                        'Live is connected')
                      : 'Live is not connected'}
                </h2>
                <p>{connection?.message ?? 'Checking the TRAX control surface.'}</p>
                {connection?.bridgeVersion && (
                  <p className="quiet" data-testid="loaded-bridge-version">
                    Loaded companion {connection.bridgeVersion}. This is the version Live reports,
                    not just the files installed on disk.
                  </p>
                )}
                {!isNative && <p className="quiet">You are working in the demo project.</p>}
                <button
                  className="primary-button"
                  disabled={!!busy || liveBusy}
                  onClick={() => void changeMode(isNative ? 'fixture' : 'native')}
                >
                  {isNative ? 'Switch to demo project' : 'Use current Live session'}
                </button>
              </div>
            </div>
            {!connection?.status.startsWith('live-') && !isNative && (
              <div className="setup-steps">
                <article>
                  <span>1</span>
                  <h3>Turn on the TRAX control surface</h3>
                  <p>
                    In Live’s Settings, open Link, Tempo &amp; MIDI and choose TRAX Companion v1 as
                    a Control Surface. Its MIDI Input and Output can stay None. In Live’s Audio
                    Settings, choose your normal audio output and resolve any startup warning. Keep
                    the Mac unlocked while setting this up.
                  </p>
                </article>
                <article>
                  <span>2</span>
                  <h3>Work on a saved copy</h3>
                  <p>
                    Save your set, then open the copy you want TRAX to work on. TRAX never closes or
                    replaces a set.
                  </p>
                </article>
                <article>
                  <span>3</span>
                  <h3>Authorize, preview, apply</h3>
                  <p>
                    Authorize that saved copy in Loops to Arrangement, preview, then apply. Only the
                    previewed clips are added.
                  </p>
                </article>
              </div>
            )}
            {connection?.observed && (
              <section className="observed-session">
                <h2>Observed in Live</h2>
                <p>
                  Ableton Live {connection.version ?? 'version unknown'} ·{' '}
                  {connection.observed.identity.savedPath?.split('/').at(-1) ?? 'Unsaved set'}
                </p>
                <p>
                  {connection.observed.tempo ?? 'Unknown'} BPM · {connection.observed.tracks.length}{' '}
                  tracks · {connection.observed.transport.playing ? 'Playing' : 'Stopped'}
                  {connection.observed.selection.loopStartBeat !== null &&
                  connection.observed.selection.loopLengthBeats !== null
                    ? ` · Loop brace ${rangeSummary({
                        start: connection.observed.selection.loopStartBeat,
                        end:
                          connection.observed.selection.loopStartBeat +
                          connection.observed.selection.loopLengthBeats,
                        unit: 'beats',
                      })}`
                    : ''}
                </p>
                <p className="quiet">
                  Names, saved path and clip positions are observed. Observing a set does not
                  authorize edits.
                </p>
                {connection.observed.tracks.map((t) => (
                  <article key={t.id}>
                    <strong>{t.name}</strong>
                    <span>
                      {t.arrangementReadable
                        ? `${t.clips.length} arrangement clips`
                        : 'Arrangement unavailable'}
                    </span>
                    <small>
                      {t.devices.map((d) => d.name).join(' · ') || 'No observed devices'}
                    </small>
                  </article>
                ))}
                {connection.observed.truncated && (
                  <p>Observation was bounded. More material may be present.</p>
                )}
              </section>
            )}
            {isNative && (
              <details className="connection-diagnostics">
                <summary>Selection support</summary>
                <p className="quiet">
                  Checks which selection members the Live API exposes. Nothing is invoked and
                  nothing in Live changes.
                </p>
                <button
                  className="secondary-button"
                  disabled={!!busy || liveBusy}
                  onClick={() =>
                    void execute('selection-support', async () =>
                      setSelectionSupport(await host.nativeSelectionSupport()),
                    )
                  }
                >
                  Check selection support
                </button>
                {selectionSupport && (
                  <>
                    <p>
                      Highlighted Arrangement selection:{' '}
                      {selectionSupport.timeSelection.verified ? 'verified' : 'not verified'}.{' '}
                      {selectionSupport.timeSelection.reason}
                    </p>
                    <p>
                      Loop brace:{' '}
                      {selectionSupport.loopBrace.readable &&
                      selectionSupport.loopBrace.loopStartBeat !== null &&
                      selectionSupport.loopBrace.loopLengthBeats !== null
                        ? `${rangeSummary({
                            start: selectionSupport.loopBrace.loopStartBeat,
                            end:
                              selectionSupport.loopBrace.loopStartBeat +
                              selectionSupport.loopBrace.loopLengthBeats,
                            unit: 'beats',
                          })} · loop ${selectionSupport.loopBrace.loopEnabled ? 'on' : 'off'}`
                        : 'not readable'}
                      . Selected track: {selectionSupport.selectedTrack?.name ?? 'none'}.
                    </p>
                    <pre>{JSON.stringify(selectionSupport, null, 2)}</pre>
                  </>
                )}
              </details>
            )}
            <details className="connection-diagnostics">
              <summary>Connection details</summary>
              <pre>
                {JSON.stringify(connection?.details ?? { status: connection?.status }, null, 2)}
              </pre>
            </details>
          </section>
        )}
      </main>
      <footer className="app-footer">
        <span>
          <i className="local-dot" />
          {modeLabel}
          {isNative && (
            <>
              <span className="footer-divider" />
              {session.name}
            </>
          )}
        </span>
        <span>{provider?.label ?? 'Local only · no model connected'}</span>
        <span>
          Version <strong>{APP_VERSION}</strong>
        </span>
      </footer>
      {settings && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSettings(false);
          }}
        >
          <section
            ref={dialogRef}
            className="settings-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-title"
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSettings(false);
            }}
          >
            <header>
              <h2 id="settings-title">Settings</h2>
              <button
                className="icon-button"
                onClick={() => setSettings(false)}
                aria-label="Close settings"
              >
                <X size={18} />
              </button>
            </header>
            {preferences && (
              <>
                <label className="field-label" htmlFor="genre">
                  Context for new tasks
                </label>
                <select
                  id="genre"
                  value={preferences.genre}
                  onChange={(e) =>
                    setPreferences({
                      ...preferences,
                      genre: e.target.value as ProducerIntent['genre'],
                    })
                  }
                >
                  <option value="tech-house">Tech house</option>
                  <option value="vocal-house">Vocal house</option>
                  <option value="future-rave">Future rave</option>
                  <option value="trance">Trance</option>
                  <option value="unspecified">No genre guidance</option>
                </select>
                <label className="field-label" htmlFor="protection-note">
                  A note about what to protect
                </label>
                <textarea
                  id="protection-note"
                  rows={3}
                  maxLength={1000}
                  value={preferences.protectionNote}
                  onChange={(e) =>
                    setPreferences({ ...preferences, protectionNote: e.target.value })
                  }
                />
                <p className="quiet">
                  A visible personal note. It does not change the enforced task protections.
                </p>
                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={preferences.reducedMotion}
                    onChange={(e) =>
                      setPreferences({ ...preferences, reducedMotion: e.target.checked })
                    }
                  />
                  Reduced motion
                </label>
                <label className="toggle-row">
                  <input
                    type="checkbox"
                    checked={fallback}
                    onChange={(e) => setFallback(e.target.checked)}
                  />
                  Use accessible canvas fallback
                </label>
                <section className="provider-settings" aria-label="Model-backed planning">
                  <div className="provider-state">
                    <span
                      className={`local-dot ${provider?.state === 'verified' ? 'active' : ''}`}
                    />
                    <div>
                      <strong>Model-backed planning</strong>
                      <p>{provider?.label ?? 'Local only · no model connected'}</p>
                      {provider && provider.usage.requests > 0 && (
                        <p className="quiet">
                          {provider.usage.requests} of {provider.maxRequests} requests reserved · $
                          {provider.usage.costReservedUsd.toFixed(2)} of $
                          {provider.maxTotalCostUsd.toFixed(2)} reserved ·{' '}
                          {provider.usage.inputTokens + provider.usage.outputTokens} tokens
                          {provider.usage.lastError
                            ? ` · last issue: ${provider.usage.lastError}`
                            : ''}
                        </p>
                      )}
                    </div>
                  </div>
                  {providerDraft && (
                    <>
                      <p className="field-label">Who interprets your wording</p>
                      <div className="route-choices" role="radiogroup" aria-label="Reasoning route">
                        {(
                          [
                            {
                              id: 'rules',
                              title: 'Local rules',
                              detail:
                                'No model. Supported wording only; unclear wording asks one question.',
                              available: true,
                            },
                            {
                              id: 'assistant',
                              title: 'Official assistant (Claude Code on this Mac, your sign-in)',
                              detail: provider?.assistant.installed
                                ? provider.assistant.login === 'logged_in'
                                  ? `Installed${provider.assistant.version ? ` (${provider.assistant.version})` : ''}. Runs with TRAX’s four tools only; your own login and plan limits apply.`
                                  : `Installed, but the client’s sign-in is ${provider.assistant.login === 'expired' ? 'expired' : 'missing'}. Run “claude auth login” in a terminal; TRAX never handles the credential.`
                                : 'Claude Code was not found on this Mac.',
                              available: !!provider?.assistant.installed,
                            },
                            {
                              id: 'local-model',
                              title: 'Local model (Qwen2.5-1.5B Instruct, 4-bit, MLX)',
                              detail: provider?.local.installed
                                ? `Apache-2.0, revision ${provider.local.revision.slice(0, 8)}. Runs on this Mac only; no network.${provider.local.lastRun ? ` Last run ${provider.local.lastRun.status} in ${(provider.local.lastRun.durationMs / 1000).toFixed(1)} s.` : ''}`
                                : 'Runtime or weights are not installed.',
                              available: !!provider?.local.installed,
                            },
                            {
                              id: 'anthropic',
                              title: 'Anthropic API (metered, your key)',
                              detail: 'Off until you enter a key, consent and limits below.',
                              available: true,
                            },
                          ] as const
                        ).map((choice) => (
                          <label
                            key={choice.id}
                            className={`route-choice ${!choice.available ? 'unavailable' : ''}`}
                          >
                            <input
                              type="radio"
                              name="reasoning-route"
                              value={choice.id}
                              checked={providerDraft.route === choice.id}
                              onChange={() =>
                                setProviderDraft({ ...providerDraft, route: choice.id })
                              }
                            />
                            <span>
                              <strong>{choice.title}</strong>
                              <small>{choice.detail}</small>
                            </span>
                          </label>
                        ))}
                      </div>
                      <label className="toggle-row">
                        <input
                          type="checkbox"
                          checked={providerDraft.shareTrackNames}
                          onChange={(e) =>
                            setProviderDraft({
                              ...providerDraft,
                              shareTrackNames: e.target.checked,
                            })
                          }
                        />
                        Let the assistant or local model see track names (otherwise neutral labels)
                      </label>
                      <p className="quiet">
                        Every route sends only your wording, tempo, meter, bar counts and inferred
                        part labels. No audio, file paths or notes leave the app. The key below is
                        stored in an owner-only file in the app data folder, never in the project.
                      </p>
                      <label className="toggle-row">
                        <input
                          type="checkbox"
                          checked={providerDraft.enabled}
                          onChange={(e) =>
                            setProviderDraft({ ...providerDraft, enabled: e.target.checked })
                          }
                        />
                        Allow the Anthropic Messages API when that route is selected
                      </label>
                      <label className="field-label" htmlFor="provider-model">
                        Model
                      </label>
                      <select
                        id="provider-model"
                        value={providerDraft.model}
                        onChange={(e) =>
                          setProviderDraft({
                            ...providerDraft,
                            model: e.target.value as ProviderSettingsInput['model'],
                          })
                        }
                      >
                        <option value="claude-opus-5">claude-opus-5</option>
                        <option value="claude-sonnet-5">claude-sonnet-5</option>
                      </select>
                      <label className="field-label" htmlFor="provider-key">
                        API key{' '}
                        {provider?.configured ? '(a key is stored; leave empty to keep it)' : ''}
                      </label>
                      <input
                        id="provider-key"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          provider?.configured
                            ? '••••••••'
                            : 'Paste the key from your Anthropic console'
                        }
                        value={providerKey}
                        onChange={(e) => setProviderKey(e.target.value.trim())}
                      />
                      <label className="toggle-row">
                        <input
                          type="checkbox"
                          checked={providerDraft.textConsent}
                          onChange={(e) =>
                            setProviderDraft({ ...providerDraft, textConsent: e.target.checked })
                          }
                        />
                        Send the wording I type
                      </label>
                      <label className="toggle-row">
                        <input
                          type="checkbox"
                          checked={providerDraft.sessionSummaryConsent}
                          onChange={(e) =>
                            setProviderDraft({
                              ...providerDraft,
                              sessionSummaryConsent: e.target.checked,
                            })
                          }
                        />
                        Send tempo, meter, bar counts and inferred part labels
                      </label>
                      <div className="scope-grid">
                        <label>
                          Request limit
                          <input
                            type="number"
                            min="1"
                            max="200"
                            aria-label="Provider request limit"
                            value={providerDraft.maxRequests}
                            onChange={(e) =>
                              setProviderDraft({
                                ...providerDraft,
                                maxRequests: Math.max(
                                  1,
                                  Math.min(200, Number(e.target.value) || 1),
                                ),
                              })
                            }
                          />
                          <small>calls</small>
                        </label>
                        <label>
                          Spend limit
                          <input
                            type="number"
                            min="0.01"
                            max="50"
                            step="0.5"
                            aria-label="Provider spend limit in dollars"
                            value={providerDraft.maxTotalCostUsd}
                            onChange={(e) =>
                              setProviderDraft({
                                ...providerDraft,
                                maxTotalCostUsd: Math.max(
                                  0.01,
                                  Math.min(50, Number(e.target.value) || 0.01),
                                ),
                              })
                            }
                          />
                          <small>USD</small>
                        </label>
                      </div>
                      <div className="proposal-actions">
                        <button
                          className="secondary-button"
                          disabled={!!busy}
                          onClick={() =>
                            void execute('provider', async () => {
                              const status = await host.saveProvider({
                                ...providerDraft,
                                ...(providerKey ? { apiKey: providerKey } : {}),
                              });
                              setProvider(status);
                              setProviderKey('');
                              setNotice(`Model planning: ${status.label}.`);
                            })
                          }
                        >
                          Save model settings
                        </button>
                        {provider?.configured && (
                          <button
                            className="text-button"
                            disabled={!!busy}
                            onClick={() =>
                              void execute('provider', async () => {
                                const status = await host.saveProvider({
                                  ...providerDraft,
                                  enabled: false,
                                  clearKey: true,
                                });
                                setProvider(status);
                                setProviderKey('');
                                setNotice('The stored key was removed. Planning is local only.');
                              })
                            }
                          >
                            Remove stored key
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </section>
                <button
                  className="primary-button"
                  onClick={() =>
                    void execute('preferences', async () => {
                      setPreferences(await host.savePreferences(preferences));
                      setSettings(false);
                      setNotice(
                        'Preferences saved locally. Existing task approvals are unchanged.',
                      );
                    })
                  }
                >
                  Save preferences
                  <Check size={15} />
                </button>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
