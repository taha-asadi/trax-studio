import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Interpretation, Role } from '../contracts';
import type { InterpretationContext } from './local';
import { buildAssistantContext, interpretAssistantProposal } from './assistant-context';
import { validateProposal, type AssistantContext } from './mcp-server';
import { mentionedRoles, readWordingCues } from '../engine/cues';
import { parseRepeatCount, statedDestinationBars } from './local';
import { ProviderError } from './provider';

/**
 * The on-device route: a pinned open-weight model run by MLX LM in a separate worker process,
 * fed the same permitted context as the assistant route, answering with the same bounded
 * proposal schema, validated by the same rules. No network, no listening, no authority.
 */
export const LOCAL_MODEL = {
  repo: 'mlx-community/Qwen2.5-1.5B-Instruct-4bit',
  revision: '8b403126fc14f14cfc99bb4cfa72ecbc129ea677',
  license: 'Apache-2.0',
  publisher: 'mlx-community (Qwen2.5 by Alibaba Cloud)',
  quantization: '4-bit, group size 64',
  approximateBytes: 880_172_463,
} as const;
export interface LocalModelOptions {
  python: string;
  worker: string;
  modelPath: string;
  timeoutMs?: number;
  maxTokens?: number;
  shareTrackNames: boolean;
  /** One bounded repair turn after a rejected first pass (default on). */
  repair?: boolean;
  spawnImpl?: typeof spawn;
}
export interface LocalModelEvidence {
  requestId: string;
  available: boolean;
  exitCode: number | null;
  durationMs: number;
  loadMs?: number;
  generateMs?: number;
  promptTokens?: number;
  outputTokens?: number;
  maxRssMB?: number;
  raw?: string;
  /** Final acceptance after at most one repair. */
  accepted?: boolean;
  reasons?: string[];
  /** First-pass acceptance, reported separately from the repaired result. */
  firstPassAccepted?: boolean;
  firstPassReasons?: string[];
  repaired?: boolean;
  repairMs?: number;
  /** The compact decision the model returned (after JSON extraction). */
  decision?: unknown;
  /** Code-side permission adjustments applied to the decision (recorded, never hidden). */
  adjustments?: string[];
  error?: string;
}
export interface LocalModelResult {
  interpretation: Interpretation;
  evidence: LocalModelEvidence;
}
/** The one small decision the model is asked for; everything numeric is computed by code. */
export interface ModelDecision {
  workflow: 'develop' | 'intro' | 'outro' | 'contrast' | 'other';
  layer: { ref: string; choice: 'enter_later' | 'exit_final' | 'withhold_all' } | null;
  note?: string;
}
/** The workflow the wording names outright; code reads it, the model must not contradict it. */
export function keywordWorkflow(
  goal: string,
  cues: ReturnType<typeof readWordingCues>,
): 'develop' | 'intro' | 'outro' | 'contrast' | null {
  const input = goal.toLowerCase();
  if (/\bintro\b/.test(input)) return 'intro';
  if (/\boutro\b/.test(input)) return 'outro';
  if (/\bcontrast(?:ing)?\b/.test(input) || cues.breakdown) return 'contrast';
  if (/\b(?:repeat|extend|double|triple|again|once more|loop it|copy)\b/.test(input))
    return 'develop';
  return null;
}
const decorativeOrder = ['hats', 'fx', 'percussion', 'pad', 'lead'];
const decorative = new Set(decorativeOrder);
/**
 * The compact decision problem: the goal, the numbers code already knows, the layers that may
 * change (by ref) and the protected parts. No IDs to invent, no lengths to compute.
 */
export function buildDecisionContext(assistantContext: AssistantContext, goal: string) {
  const cues = readWordingCues(goal);
  const sourceBars = assistantContext.region.bars;
  const repeats = parseRepeatCount(goal.toLowerCase());
  const stated = statedDestinationBars(goal);
  const destinationBars = stated ?? (repeats !== undefined ? repeats * sourceBars : undefined);
  const protectedParts = new Set<string>(['kick', 'bass', ...cues.keepRoles]);
  for (const role of cues.releaseRoles) protectedParts.delete(role);
  const keyword = keywordWorkflow(goal, cues);
  const named = mentionedRoles(goal).filter(
    (r) => !cues.releaseRoles.includes(r) && !cues.keepRoles.includes(r),
  );
  // Which layers the model may choose from is a permission code decides: for a plain repeat
  // only a part the wording names (or, with a variation cue, the layers the teaching reserves,
  // never the lead); when the producer already said what leaves, nothing else is offered.
  const allowed = (part: string) => {
    if (named.length) return named.includes(part as Role);
    if (keyword === 'develop') return cues.variation && part !== 'lead';
    if (cues.releaseRoles.length) return false;
    return true;
  };
  const candidateLayers = assistantContext.tracks
    .filter(
      (t) =>
        t.included &&
        decorative.has(t.part) &&
        !protectedParts.has(t.part) &&
        !t.dependency &&
        t.confidence !== 'unknown' &&
        allowed(t.part),
    )
    .sort((a, b) => decorativeOrder.indexOf(a.part) - decorativeOrder.indexOf(b.part))
    .map((t) => ({ ref: t.ref, part: t.part, label: t.label }));
  return {
    goal: assistantContext.goal,
    tempo: assistantContext.tempo,
    meter: assistantContext.meter,
    sourceBars,
    destinationBars: destinationBars ?? null,
    workflows: ['develop', 'intro', 'outro', 'contrast', 'other'],
    keywordWorkflow: keyword,
    candidateLayers,
    protected: [...protectedParts],
    cues: {
      variation: cues.variation,
      breakdown: cues.breakdown,
      releaseRoles: cues.releaseRoles,
      keepRoles: cues.keepRoles,
    },
    answerShape: {
      workflow: 'develop|intro|outro|contrast|other',
      layer: '{ref, choice: enter_later|exit_final|withhold_all} or null',
      note: 'one short sentence',
    },
    guidance: assistantContext.guidance.map((g) => ({ id: g.id, title: g.title })),
  };
}
/** Code maps the decision to the shared proposal schema; the same validation applies. */
export function decisionToProposal(
  decision: unknown,
  context: ReturnType<typeof buildDecisionContext>,
  adjustments: string[] = [],
): unknown {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return decision;
  const d = decision as Partial<ModelDecision> & Record<string, unknown>;
  // Small models write the JSON null as the string "null" (and "none"); that is the absence of
  // a value, not a question or a layer. Case of the workflow word is not a decision either.
  const isNullish = (value: unknown) =>
    value === null ||
    value === undefined ||
    (typeof value === 'string' && /^\s*(?:null|none|nil|n\/a|undefined|-)?\s*$/i.test(value));
  const proposal: Record<string, unknown> = {
    workflow: typeof d.workflow === 'string' ? d.workflow.trim().toLowerCase() : d.workflow,
  };
  // The keyword workflow is a fact code read from the wording; the model may not override it.
  if (context.keywordWorkflow && proposal.workflow !== 'other')
    proposal.workflow = context.keywordWorkflow;
  let layer =
    d.layer && typeof d.layer === 'object' && !isNullish((d.layer as { ref?: unknown }).ref)
      ? (d.layer as { ref?: unknown; choice?: unknown })
      : undefined;
  // The candidate list is a permission code decided. A layer outside it is not applied: when
  // nothing was offered the model was not asked about layers; a part name in place of a ref is
  // resolved only when exactly one candidate has that part. Every adjustment is recorded.
  if (layer) {
    const ref = String(layer.ref);
    const byRef = context.candidateLayers.find((c) => c.ref === ref);
    const byPart = context.candidateLayers.filter((c) => c.part === ref.toLowerCase());
    if (!context.candidateLayers.length) {
      adjustments.push(`layer ${ref} ignored: no layer was offered for this request`);
      layer = undefined;
    } else if (!byRef && byPart.length === 1) {
      adjustments.push(`layer ${ref} resolved to ${byPart[0]!.ref} by part name`);
      layer = { ...layer, ref: byPart[0]!.ref };
    } else if (!byRef) {
      adjustments.push(`layer ${ref} ignored: not among the offered candidates`);
      layer = undefined;
    }
  }
  if (layer && layer.choice !== 'keep')
    proposal.layerChanges = [{ trackRef: layer.ref, choice: layer.choice, afterPasses: 1 }];
  if (context.destinationBars) proposal.destinationBars = context.destinationBars;
  if (context.cues.keepRoles.length) proposal.keepRoles = context.cues.keepRoles;
  if (typeof d.note === 'string' && d.note.trim()) proposal.note = d.note.trim().slice(0, 300);
  return proposal;
}
export function localModelAvailable(
  options: Pick<LocalModelOptions, 'python' | 'worker' | 'modelPath'>,
): boolean {
  return existsSync(options.python) && existsSync(options.worker) && existsSync(options.modelPath);
}
export function createLocalModelRoute(options: LocalModelOptions) {
  const timeoutMs = options.timeoutMs ?? 90000;
  return {
    async interpret(
      goal: string,
      context: InterpretationContext,
      signal?: AbortSignal,
    ): Promise<LocalModelResult> {
      if (!goal.trim() || goal.length > 2000)
        throw new ProviderError(
          'payload_rejected',
          'The goal is empty or too long for the local model.',
        );
      const requestId = `local_${randomUUID().replaceAll('-', '')}`;
      const unavailable = (error: string, message: string): LocalModelResult => ({
        evidence: { requestId, available: false, exitCode: null, durationMs: 0, error },
        interpretation: { status: 'unsupported', explanation: message, mode: 'local-model' },
      });
      if (!localModelAvailable(options))
        return unavailable(
          'not_installed',
          'The local model runtime or weights are not installed on this Mac.',
        );
      const assistantContext = buildAssistantContext(context, {
        requestId,
        goal,
        shareTrackNames: options.shareTrackNames,
        destinationDerived: false,
      });
      const started = Date.now();
      const decisionContext = buildDecisionContext(assistantContext, goal);
      const spawnImpl = options.spawnImpl ?? spawn;
      const evidence: LocalModelEvidence = {
        requestId,
        available: true,
        exitCode: null,
        durationMs: 0,
      };
      const unsupportedResult = (message: string): LocalModelResult => ({
        evidence: { ...evidence, durationMs: Date.now() - started },
        interpretation: { status: 'unsupported', explanation: message, mode: 'local-model' },
      });
      const run = async (
        history?: { role: 'assistant' | 'user'; content: string }[],
      ): Promise<
        | { kind: 'payload'; payload: Record<string, unknown>; exitCode: number | null }
        | { kind: 'timeout' }
        | { kind: 'unreadable'; stderr: string; exitCode: number | null }
      > => {
        // A request superseded before the worker starts is not worth a model run.
        if (signal?.aborted) return { kind: 'timeout' };
        const child = spawnImpl(options.python, [options.worker], {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: process.env.HOME ?? '/tmp',
            HF_HUB_OFFLINE: '1',
            TRANSFORMERS_OFFLINE: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '',
          stderr = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < 500_000) stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 200_000) stderr += chunk.toString('utf8');
        });
        child.stdin?.end(
          JSON.stringify({
            modelPath: options.modelPath,
            maxTokens: options.maxTokens ?? 160,
            context: decisionContext,
            ...(history ? { history } : {}),
          }),
        );
        let timedOut = false;
        const exitCode = await new Promise<number | null>((resolveExit, reject) => {
          const onAbort = () => {
            timedOut = true;
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 3000).unref();
          };
          const timer = setTimeout(onAbort, timeoutMs);
          signal?.addEventListener('abort', onAbort, { once: true });
          child.once('error', (error) => {
            clearTimeout(timer);
            reject(
              new ProviderError(
                'transport_failed',
                `The local worker could not start: ${error.message}`,
              ),
            );
          });
          child.once('close', (code) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolveExit(code);
          });
        });
        if (timedOut) return { kind: 'timeout' };
        try {
          const payload = JSON.parse(
            stdout.trim().split('\n').filter(Boolean).at(-1) ?? '',
          ) as Record<string, unknown>;
          return { kind: 'payload', payload, exitCode };
        } catch {
          return { kind: 'unreadable', stderr, exitCode };
        }
      };
      const first = await run();
      if (first.kind === 'timeout')
        return {
          evidence: {
            ...evidence,
            durationMs: Date.now() - started,
            error: signal?.aborted ? 'cancelled' : 'timeout',
          },
          interpretation: {
            status: 'unsupported',
            explanation: signal?.aborted
              ? 'The local model run was cancelled.'
              : 'The local model did not answer in time.',
            mode: 'local-model',
          },
        };
      if (first.kind === 'unreadable') {
        evidence.exitCode = first.exitCode;
        evidence.error = 'worker_output';
        evidence.raw = first.stderr.slice(-400);
        return unsupportedResult('The local worker returned no readable result.');
      }
      const absorb = (payload: Record<string, unknown>) => {
        const timing = (payload.timing ?? {}) as { loadMs?: number; generateMs?: number };
        evidence.loadMs = timing.loadMs;
        evidence.generateMs = (evidence.generateMs ?? 0) + (timing.generateMs ?? 0);
        evidence.promptTokens = payload.promptTokens as number | undefined;
        evidence.outputTokens = payload.outputTokens as number | undefined;
        evidence.maxRssMB = Math.max(
          evidence.maxRssMB ?? 0,
          (payload.maxRssMB as number | undefined) ?? 0,
        );
        evidence.raw = typeof payload.raw === 'string' ? payload.raw.slice(0, 1200) : undefined;
      };
      evidence.exitCode = first.exitCode;
      absorb(first.payload);
      if (first.payload.ok !== true) {
        evidence.error = String(first.payload.error ?? 'worker_failed');
        evidence.firstPassAccepted = false;
        evidence.firstPassReasons = [String(first.payload.message ?? evidence.error)];
      }
      const isOther = (value: unknown) =>
        !!value &&
        typeof value === 'object' &&
        String((value as { workflow?: unknown }).workflow ?? '')
          .trim()
          .toLowerCase() === 'other';
      const outside = (value: unknown): LocalModelResult => {
        const note = (value as { note?: unknown })?.note;
        evidence.accepted = true;
        evidence.reasons = [];
        evidence.durationMs = Date.now() - started;
        return {
          evidence,
          interpretation: {
            status: 'unsupported',
            explanation: `The local model could not map this wording to a supported arrangement operation${typeof note === 'string' && note.trim() ? `: ${note.trim().slice(0, 200)}` : '.'} TRAX copies and arranges existing clips; it does not write notes, choose sounds or change the tempo.`,
            mode: 'local-model',
          },
        };
      };
      let decision = first.payload.ok === true ? first.payload.proposal : undefined;
      if (decision !== undefined && isOther(decision)) {
        evidence.firstPassAccepted = true;
        evidence.firstPassReasons = [];
        evidence.decision = decision;
        return outside(decision);
      }
      const adjustments: string[] = [];
      let verdict =
        decision !== undefined
          ? validateProposal(
              assistantContext,
              decisionToProposal(decision, decisionContext, adjustments),
            )
          : { accepted: false, reasons: evidence.firstPassReasons ?? ['No decision returned.'] };
      evidence.adjustments = adjustments;
      evidence.firstPassAccepted = verdict.accepted;
      evidence.firstPassReasons = verdict.reasons;
      evidence.decision = decision;
      // One bounded repair: the model sees its own answer and the exact reasons, once.
      if (!verdict.accepted && !signal?.aborted && options.repair !== false) {
        const repairStarted = Date.now();
        const second = await run([
          { role: 'assistant', content: evidence.raw ?? JSON.stringify(decision ?? null) },
          {
            role: 'user',
            content: `That answer was rejected: ${verdict.reasons.join(' ')} Answer again with exactly one JSON object of the required shape: workflow (equal to keywordWorkflow when it is not null), layer (one of candidateLayers by ref, or null), note.`,
          },
        ]);
        evidence.repaired = true;
        evidence.repairMs = Date.now() - repairStarted;
        if (second.kind === 'payload' && second.payload.ok === true) {
          absorb(second.payload);
          decision = second.payload.proposal;
          if (isOther(decision)) {
            evidence.decision = decision;
            return outside(decision);
          }
          adjustments.length = 0;
          verdict = validateProposal(
            assistantContext,
            decisionToProposal(decision, decisionContext, adjustments),
          );
          evidence.decision = decision;
          evidence.adjustments = adjustments;
        } else if (second.kind === 'payload') {
          absorb(second.payload);
          verdict = {
            accepted: false,
            reasons: [String(second.payload.error ?? 'worker_failed')],
          };
        } else
          verdict = {
            accepted: false,
            reasons: [
              second.kind === 'timeout'
                ? 'The repair attempt timed out.'
                : 'Unreadable repair output.',
            ],
          };
      }
      evidence.accepted = verdict.accepted;
      evidence.reasons = verdict.reasons;
      evidence.durationMs = Date.now() - started;
      if (!verdict.accepted || !verdict.proposal)
        return {
          evidence,
          interpretation: {
            status: 'unsupported',
            explanation: `The local model's proposal was not accepted: ${verdict.reasons.join(' ')}`,
            mode: 'local-model',
          },
        };
      return {
        evidence,
        interpretation: interpretAssistantProposal(verdict.proposal, context, 'local-model'),
      };
    },
  };
}
