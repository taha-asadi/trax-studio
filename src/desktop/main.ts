import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  session as electronSession,
  Menu,
} from 'electron';
import { readFile, writeFile, realpath, mkdir, lstat, chmod, rm } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { planRequestSchema } from './plan-request-schema';
import { existsSync } from 'node:fs';
import { SampleCatalog } from '../catalog';
import { Engine, FixtureHost, createFixtureSession, localInterpreter } from '../engine';
import type { Interpreter } from '../engine';
import type {
  Session,
  OperationReceipt,
  ProducerIntent,
  EngineState,
  Role,
  Range,
  HostMode,
} from '../contracts';
import { LocalStore } from './store';
import {
  browseApprovedFolder,
  grantAudio,
  readGrantedAudio,
  isWithin,
  type FileGrant,
} from './files';
import { exportSessionMidi } from './midi';
import type {
  ConnectionView,
  LibraryResult,
  ProjectPreferences,
  ProviderSettingsInput,
  ProviderStatusView,
} from '../ui/host';
import {
  ANTHROPIC_MESSAGES_ENDPOINT,
  LOCAL_MODEL,
  PLANNER_MODELS,
  ProviderError,
  createAnthropicTransport,
  createBoundedProvider,
  createClaudeCodeRoute,
  createLocalModelRoute,
  localModelAvailable,
  parseLocalIntent,
  scrubAmbientAnthropicEnvironment,
  type AnthropicTransport,
} from '../interaction';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { probeBridge, readBridgeSession } from '../bridge';
import { NativeHostAdapter } from '../bridge/native';
import type { NativeAdapterState, AuthorizedNativeCopy } from '../bridge/native/types';
import { verifyNativeCopy } from '../bridge/native/grants';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'trax',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);
if (process.env.TRAX_DATA_DIR) app.setPath('userData', resolve(process.env.TRAX_DATA_DIR));
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
let window: BrowserWindow | null = null;
let store: LocalStore;
let engine: Engine;
let mode: HostMode = 'fixture';
let fixtureEngine: Engine;
let nativeEngine: Engine;
let nativeHost: NativeHostAdapter;
let nativePlaybackTaskId: string | undefined;
app.on('second-instance', () => {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
});
const grants = new Map<string, FileGrant>();
const basePrefs: ProjectPreferences = {
  genre: 'tech-house',
  protectionNote: 'Keep pitches, timing, expression, sounds and routing intact.',
  reducedMotion: false,
};
const preferencesSchema = z
  .object({
    genre: z.enum(['tech-house', 'vocal-house', 'future-rave', 'trance', 'unspecified']),
    protectionNote: z.string().max(1000),
    reducedMotion: z.boolean(),
  })
  .strict();
const commandSchema = z
  .object({
    version: z.literal(1),
    command: z.enum([
      'snapshot',
      'set-mode',
      'set-native-roles',
      'approve-native-copy',
      'native-playback',
      'native-source-playback',
      'native-selection-support',
      'plan',
      'plan-request',
      'cancel-plan-request',
      'apply',
      'stop',
      'restore',
      'keep',
      'auditioned',
      'choose-audio',
      'read-audio',
      'choose-folder',
      'library',
      'catalog-status',
      'choose-catalog',
      'approve-catalog-folder',
      'catalog-search',
      'catalog-import',
      'connection',
      'preferences',
      'save-preferences',
      'compact',
      'export-fixture',
      'provider-status',
      'save-provider',
      'native-authorization',
    ]),
    payload: z.unknown().optional(),
  })
  .strict();

/* ---------- Model-backed planning: configuration, credential, usage and the interpreter ---------- */
interface ProviderConfig {
  route: 'rules' | 'assistant' | 'local-model' | 'anthropic';
  assistantModel: 'sonnet' | 'opus' | 'haiku';
  shareTrackNames: boolean;
  enabled: boolean;
  model: (typeof PLANNER_MODELS)[number];
  textConsent: boolean;
  sessionSummaryConsent: boolean;
  maxRequests: number;
  maxTotalCostUsd: number;
}
interface RouteRun {
  at: string;
  route: string;
  status: string;
  durationMs: number;
  recorded?: boolean;
  loadMs?: number;
  generateMs?: number;
  detail?: string;
}
type ProviderUsage = ProviderStatusView['usage'];
const providerDefaults: ProviderConfig = {
  route: 'rules',
  assistantModel: 'sonnet',
  shareTrackNames: false,
  enabled: false,
  model: 'claude-opus-5',
  textConsent: false,
  sessionSummaryConsent: false,
  maxRequests: 25,
  maxTotalCostUsd: 2,
};
const providerSettingsSchema = z
  .object({
    route: z.enum(['rules', 'assistant', 'local-model', 'anthropic']),
    assistantModel: z.enum(['sonnet', 'opus', 'haiku']),
    shareTrackNames: z.boolean(),
    apiKey: z
      .string()
      .min(16)
      .max(512)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    clearKey: z.boolean().optional(),
    enabled: z.boolean(),
    model: z.enum(PLANNER_MODELS),
    textConsent: z.boolean(),
    sessionSummaryConsent: z.boolean(),
    maxRequests: z.number().int().min(1).max(200),
    maxTotalCostUsd: z.number().min(0.01).max(50),
  })
  .strict();
const credentialPath = () => join(app.getPath('userData'), 'provider-credential.json');
function providerConfig(): ProviderConfig {
  const stored = store.get<Partial<ProviderConfig>>('provider-v1') ?? {};
  const merged = { ...providerDefaults, ...stored };
  return PLANNER_MODELS.includes(merged.model) ? merged : { ...merged, model: 'claude-opus-5' };
}
/* ---------- Official assistant client and on-device model: availability, read only ---------- */
const ASSISTANT_CANDIDATES = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
function assistantBinary(): string | undefined {
  return ASSISTANT_CANDIDATES.find((path) => existsSync(path));
}
let assistantLoginCache:
  { at: number; login: ProviderStatusView['assistant']['login']; version?: string } | undefined;
/** `claude auth status` in a scrubbed environment: the client's own stored sign-in, never TRAX's. */
async function assistantLogin(
  path: string,
): Promise<{ login: ProviderStatusView['assistant']['login']; version?: string }> {
  if (assistantLoginCache && Date.now() - assistantLoginCache.at < 60000)
    return assistantLoginCache;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE)/.test(key)) env[key] = value;
  const run = (args: string[]) =>
    new Promise<string>((resolveRun) =>
      execFile(path, args, { env, timeout: 8000 }, (_error, stdout) =>
        resolveRun(String(stdout ?? '')),
      ),
    );
  let login: ProviderStatusView['assistant']['login'] = 'unknown';
  let version: string | undefined;
  try {
    version = (await run(['--version'])).trim().slice(0, 60) || undefined;
    const status = JSON.parse(await run(['auth', 'status'])) as { loggedIn?: boolean };
    login = status.loggedIn ? 'logged_in' : 'not_logged_in';
  } catch {
    login = 'unknown';
  }
  const last = routeRuns().find((r) => r.route === 'assistant');
  if (login === 'logged_in' && last?.detail?.includes('OAuth session expired')) login = 'expired';
  assistantLoginCache = { at: Date.now(), login, version };
  return assistantLoginCache;
}
function localModelPaths() {
  const stored = store.get<{ python?: string; modelPath?: string }>('local-model-v1') ?? {};
  const root = app.getAppPath();
  const snapshot = join(
    homedir(),
    '.cache/huggingface/hub/models--mlx-community--Qwen2.5-1.5B-Instruct-4bit/snapshots',
    LOCAL_MODEL.revision,
  );
  return {
    python: stored.python ?? join(root, '.venv-planner/bin/python'),
    worker: join(root, 'tools/local-planner/worker.py'),
    modelPath: stored.modelPath ?? snapshot,
  };
}
function routeRuns(): RouteRun[] {
  return store.get<RouteRun[]>('route-runs-v1') ?? [];
}
function recordRouteRun(run: RouteRun): void {
  store.set('route-runs-v1', [run, ...routeRuns()].slice(0, 50));
}
function providerUsage(): ProviderUsage {
  return {
    requests: 0,
    costReservedUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    verifiedCalls: 0,
    ...(store.get<Partial<ProviderUsage>>('provider-usage-v1') ?? {}),
  };
}
/** The credential lives in an owner-only file under the app data folder, never in the store or logs. */
async function readCredential(): Promise<string | null> {
  try {
    const info = await lstat(credentialPath());
    if (!info.isFile() || (info.mode & 0o077) !== 0) return null;
    const parsed = JSON.parse(await readFile(credentialPath(), 'utf8')) as { apiKey?: unknown };
    return typeof parsed.apiKey === 'string' && /^[A-Za-z0-9_-]{16,512}$/.test(parsed.apiKey)
      ? parsed.apiKey
      : null;
  } catch {
    return null;
  }
}
async function writeCredential(apiKey: string | null): Promise<void> {
  if (apiKey === null) {
    await rm(credentialPath(), { force: true });
    return;
  }
  await writeFile(credentialPath(), JSON.stringify({ apiKey }), { mode: 0o600 });
  await chmod(credentialPath(), 0o600);
}
let providerRuntime: {
  key: string;
  provider: ReturnType<typeof createBoundedProvider>;
  transport: AnthropicTransport;
} | null = null;
async function providerStatus(): Promise<ProviderStatusView> {
  const config = providerConfig();
  const usage = providerUsage();
  const configured = (await readCredential()) !== null;
  const binary = assistantBinary();
  const assistantState = binary ? await assistantLogin(binary) : { login: 'unknown' as const };
  const runs = routeRuns();
  const lastAssistant = runs.find((r) => r.route === 'assistant');
  const lastLocal = runs.find((r) => r.route === 'local-model');
  const paths = localModelPaths();
  const routeStatus = {
    route: config.route,
    assistant: {
      installed: !!binary,
      path: binary,
      version: assistantState.version,
      login: binary ? assistantState.login : ('unknown' as const),
      model: config.assistantModel,
      lastRun: lastAssistant
        ? {
            at: lastAssistant.at,
            status: lastAssistant.status,
            durationMs: lastAssistant.durationMs,
            recorded: !!lastAssistant.recorded,
          }
        : undefined,
    },
    local: {
      installed: localModelAvailable(paths),
      model: LOCAL_MODEL.repo,
      revision: LOCAL_MODEL.revision,
      license: LOCAL_MODEL.license,
      lastRun: lastLocal
        ? {
            at: lastLocal.at,
            status: lastLocal.status,
            durationMs: lastLocal.durationMs,
            loadMs: lastLocal.loadMs,
            generateMs: lastLocal.generateMs,
          }
        : undefined,
    },
    shareTrackNames: config.shareTrackNames,
  };
  const consented = config.textConsent && config.sessionSummaryConsent;
  const exhausted =
    usage.requests >= config.maxRequests || usage.costReservedUsd >= config.maxTotalCostUsd - 1e-9;
  const state: ProviderStatusView['state'] = !config.enabled
    ? 'off'
    : !configured || !consented
      ? 'not_configured'
      : exhausted
        ? 'exhausted'
        : usage.verifiedCalls > 0
          ? 'verified'
          : 'ready_untested';
  const anthropicLabel =
    state === 'off'
      ? 'Local only · no model connected'
      : state === 'not_configured'
        ? 'Model planning enabled but not configured · local only'
        : state === 'exhausted'
          ? 'Model planning budget used up · local only'
          : state === 'verified'
            ? `Model-backed planning verified · ${usage.verifiedCalls} ${usage.verifiedCalls === 1 ? 'call' : 'calls'} on ${config.model}`
            : `Provider ready (${config.model}) · live planning untested`;
  const label =
    config.route === 'assistant'
      ? !routeStatus.assistant.installed
        ? 'Official assistant selected · Claude Code not found on this Mac · planning locally'
        : routeStatus.assistant.login === 'logged_in'
          ? lastAssistant?.status === 'ready' || lastAssistant?.status === 'needs_clarification'
            ? `Official assistant (Claude Code, your login) · last run ${lastAssistant.status}`
            : 'Official assistant (Claude Code, your login) · installed, no successful run yet'
          : `Official assistant selected · Claude Code installed, sign-in ${routeStatus.assistant.login === 'expired' ? 'expired' : 'needed'} · planning locally`
      : config.route === 'local-model'
        ? !routeStatus.local.installed
          ? 'Local model selected · runtime or weights missing · planning locally'
          : lastLocal
            ? `Local model (Qwen2.5-1.5B on MLX) · last run ${lastLocal.status} in ${(lastLocal.durationMs / 1000).toFixed(1)} s`
            : 'Local model (Qwen2.5-1.5B on MLX) · installed, no run yet'
        : config.route === 'anthropic'
          ? anthropicLabel
          : 'Local rules · no model connected';
  return { ...routeStatus, configured, ...config, usage, state, label };
}
function recordProviderUsage(error?: string): void {
  if (!providerRuntime) return;
  const bounded = providerRuntime.provider.usage();
  const calls = providerRuntime.transport.usage();
  const previous = providerUsage();
  const next: ProviderUsage = {
    requests: bounded.requestsReserved,
    costReservedUsd: bounded.costReservedUsd,
    inputTokens: previous.inputTokens + calls.inputTokens - (providerRuntimeTokens?.input ?? 0),
    outputTokens: previous.outputTokens + calls.outputTokens - (providerRuntimeTokens?.output ?? 0),
    verifiedCalls:
      previous.verifiedCalls + calls.succeeded - (providerRuntimeTokens?.succeeded ?? 0),
  };
  if (error) next.lastError = error.slice(0, 300);
  providerRuntimeTokens = {
    input: calls.inputTokens,
    output: calls.outputTokens,
    succeeded: calls.succeeded,
  };
  store.set('provider-usage-v1', next);
}
let providerRuntimeTokens: { input: number; output: number; succeeded: number } | null = null;
/** The interpreter for free wording, by the selected route; every route falls back to the local rules with a stated reason. */
const pendingPlanRequests = new Map<number, { requestId?: string; controller: AbortController }>();
/**
 * Test hook: with isolated app data (TRAX_DATA_DIR) a positive TRAX_TEST_INTERPRETER_DELAY_MS
 * delays every interpretation so UI tests can reproduce a late reply. Never active otherwise.
 */
function withTestDelay(interpreter: Interpreter): Interpreter {
  const delay = Number(process.env.TRAX_TEST_INTERPRETER_DELAY_MS ?? 0);
  if (!process.env.TRAX_DATA_DIR || !(delay > 0)) return interpreter;
  return async (text, context, signal) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delay);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new Error('Interpretation cancelled: the request was superseded.'));
        },
        { once: true },
      );
    });
    return interpreter(text, context, signal);
  };
}
async function currentInterpreter(): Promise<Interpreter> {
  const config = providerConfig();
  if (config.route === 'assistant') {
    const binary = assistantBinary();
    if (!binary) return localInterpreter;
    const route = createClaudeCodeRoute({
      command: binary,
      workingDirectory: join(app.getPath('userData'), 'assistant'),
      server: {
        command: process.execPath,
        args: [join(app.getAppPath(), 'dist-desktop/mcp-server.cjs')],
      },
      model: config.assistantModel,
      shareTrackNames: config.shareTrackNames,
      timeoutMs: 150000,
    });
    return async (text, context, signal) => {
      const at = new Date().toISOString();
      try {
        const result = await route.interpret(text, context, signal);
        recordRouteRun({
          at,
          route: 'assistant',
          status: result.interpretation.status,
          durationMs: result.evidence.durationMs,
          recorded: result.evidence.recorded,
          detail: result.evidence.resultText?.slice(0, 200),
        });
        assistantLoginCache = undefined;
        if (result.interpretation.status === 'unsupported' && !result.evidence.recorded) {
          const local = parseLocalIntent(text, context);
          return {
            interpretation: {
              ...local,
              explanation: `The official assistant did not answer: ${result.interpretation.explanation} Interpreted locally instead. ${local.explanation}`,
            },
          };
        }
        return { interpretation: result.interpretation };
      } catch (error) {
        const reason =
          error instanceof ProviderError ? error.message : 'The assistant client could not run.';
        recordRouteRun({ at, route: 'assistant', status: 'failed', durationMs: 0, detail: reason });
        const local = parseLocalIntent(text, context);
        return {
          interpretation: {
            ...local,
            explanation: `${reason} Interpreted locally instead. ${local.explanation}`,
          },
        };
      }
    };
  }
  if (config.route === 'local-model') {
    const paths = localModelPaths();
    if (!localModelAvailable(paths)) return localInterpreter;
    const route = createLocalModelRoute({
      ...paths,
      shareTrackNames: config.shareTrackNames,
      timeoutMs: 90000,
    });
    return async (text, context, signal) => {
      const at = new Date().toISOString();
      const result = await route.interpret(text, context, signal);
      recordRouteRun({
        at,
        route: 'local-model',
        status: result.interpretation.status,
        durationMs: result.evidence.durationMs,
        loadMs: result.evidence.loadMs,
        generateMs: result.evidence.generateMs,
        detail: result.evidence.error,
      });
      if (result.interpretation.status === 'unsupported' && result.evidence.accepted !== true) {
        const local = parseLocalIntent(text, context);
        return {
          interpretation: {
            ...local,
            explanation: `${result.interpretation.explanation} Interpreted locally instead. ${local.explanation}`,
          },
        };
      }
      return { interpretation: result.interpretation };
    };
  }
  if (config.route !== 'anthropic') return localInterpreter;
  if (!config.enabled || !config.textConsent || !config.sessionSummaryConsent)
    return localInterpreter;
  const key = await readCredential();
  if (!key) return localInterpreter;
  if (!providerRuntime || providerRuntime.key !== key) {
    const usage = providerUsage();
    try {
      const transport = createAnthropicTransport({ apiKey: key, model: config.model });
      const provider = createBoundedProvider(
        {
          endpoint: ANTHROPIC_MESSAGES_ENDPOINT,
          credential: key,
          timeoutMs: 20000,
          initialUsage: {
            requestsReserved: usage.requests,
            costReservedUsd: usage.costReservedUsd,
          },
          authorization: {
            authorized: true,
            approvedEndpoint: ANTHROPIC_MESSAGES_ENDPOINT,
            textConsent: config.textConsent,
            sessionSummaryConsent: config.sessionSummaryConsent,
            maxRequestBytes: 32768,
            maxResponseBytes: 16384,
            maxRequests: config.maxRequests,
            maxTotalCostUsd: config.maxTotalCostUsd,
            maxCostPerRequestUsd: Math.min(0.08, config.maxTotalCostUsd / config.maxRequests),
          },
        },
        transport,
      );
      providerRuntime = { key, provider, transport };
      providerRuntimeTokens = { input: 0, output: 0, succeeded: 0 };
    } catch {
      return localInterpreter;
    }
  }
  const runtime = providerRuntime;
  return async (text, context) => {
    try {
      const result = await runtime.provider.interpret(text, context);
      recordProviderUsage();
      return {
        interpretation: result.interpretation,
        usage: {
          requests: result.usage.requestsReserved,
          costReservedUsd: result.usage.costReservedUsd,
        },
      };
    } catch (error) {
      const reason =
        error instanceof ProviderError ? error.message : 'The provider call did not complete.';
      recordProviderUsage(reason);
      const local = parseLocalIntent(text, context);
      return {
        interpretation: {
          ...local,
          explanation: `Model planning was not used: ${reason} Interpreted locally instead. ${local.explanation}`,
        },
      };
    }
  };
}
const catalogQuerySchema = z
  .object({
    text: z.string().max(256).optional(),
    role: z.string().max(80).optional(),
    kind: z.string().max(80).optional(),
    genre: z.string().max(80).optional(),
    declaredBpm: z.number().min(30).max(300).optional(),
    declaredKey: z.string().max(40).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
  })
  .strict();
function catalogPath(): string | null {
  const path =
    store.get<string>('catalogPath') ?? join(app.getPath('userData'), 'sample-catalog.sqlite');
  return existsSync(path) ? path : null;
}
function openCatalog(): SampleCatalog {
  const path = catalogPath();
  if (!path) throw new Error('Connect a local sample catalog first.');
  return new SampleCatalog(path, {
    readOnly: true,
    approvedRoots: store.get<string[]>('catalogApprovedRoots') ?? [],
  });
}
function publicFile(grant: FileGrant) {
  const { canonicalPath: _p, root: _r, identity: _i, ...file } = grant;
  return file;
}
function changed() {
  if (window && !window.isDestroyed()) window.webContents.send('trax:changed');
}
async function connection(): Promise<ConnectionView> {
  try {
    const status = await probeBridge({ timeoutMs: 5000 });
    const observed =
      ['live-read-only', 'live-native'].includes(status.state) && status.handshake
        ? await readBridgeSession({
            expectedConnectionId: status.handshake.connectionId,
            expectedSessionId: status.handshake.sessionId,
            // Use the client's bounded five-second ceiling for large Live sets.
            timeoutMs: 5000,
          })
        : undefined;
    return {
      status: status.state,
      message: status.message,
      version: status.handshake?.hostVersion,
      bridgeVersion: status.handshake?.bridgeVersion,
      observed,
      details: status,
      setup:
        'In Live Settings → Link, Tempo & MIDI, select TRAX Companion v1 as a Control Surface. Open a saved working copy, attach it in the studio and explicitly Apply a previewed supported task.',
    };
  } catch {
    return {
      status: 'unavailable',
      message: 'Ableton bridge is not connected. The local studio remains available.',
      setup:
        'The first-party bridge must be selected in Live settings. Native edits stay disabled until a saved disposable test set and recovery are verified.',
    };
  }
}
async function initialize() {
  // The app's only provider credential is the one entered in Settings. Anything inherited from the
  // launching shell (a coding-login token, a custom base URL or headers) is dropped before use.
  scrubAmbientAnthropicEnvironment(process.env);
  store = new LocalStore(join(app.getPath('userData'), 'trax-history.sqlite'));
  const stored = store.get<{ session: Session; receipts: OperationReceipt[] }>('fixture');
  const host = new FixtureHost(stored?.session ?? createFixtureSession(), stored?.receipts ?? [], {
    onPersist: async (value) => store.set('fixture', value),
  });
  fixtureEngine = new Engine(host, store);
  await fixtureEngine.init();
  nativeHost = new NativeHostAdapter({
    journal: {
      load: async () => store.get<NativeAdapterState>('native-adapter-v1'),
      save: async (state) => store.set('native-adapter-v1', state),
    },
    authorizeSession: async (savedPath) => {
      const approved = (store.get<AuthorizedNativeCopy[]>('nativeApprovedSessions') ?? []).find(
        (copy) => copy.savedPath === savedPath,
      );
      if (!approved)
        throw new Error('Authorize the current saved working copy before applying a native plan.');
      await verifyNativeCopy(approved);
      return approved;
    },
  });
  nativeEngine = new Engine(nativeHost, {
    load: async () => store.get<EngineState>('native-engine-v1'),
    save: async (state) => store.set('native-engine-v1', state),
  });
  mode = store.get<HostMode>('activeHostMode') === 'native' ? 'native' : 'fixture';
  engine = mode === 'native' ? nativeEngine : fixtureEngine;
  await engine.init();
  for (const grant of store.get<FileGrant[]>('grants') ?? []) grants.set(grant.id, grant);
  const distRoot = await realpath(join(app.getAppPath(), 'dist'));
  protocol.handle('trax', async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'app' || request.method !== 'GET')
      return new Response('Not found', { status: 404 });
    try {
      const path = await realpath(resolve(distRoot, '.' + decodeURIComponent(url.pathname)));
      if (!isWithin(distRoot, path)) return new Response('Forbidden', { status: 403 });
      if (!['.html', '.js', '.css', '.svg', '.png', '.woff2', '.map'].includes(extname(path)))
        return new Response('Unsupported resource', { status: 403 });
      const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2',
        '.map': 'application/json',
      };
      return new Response(await readFile(path), {
        headers: { 'Content-Type': mime[extname(path)], 'X-Content-Type-Options': 'nosniff' },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  electronSession.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  electronSession.defaultSession.setPermissionCheckHandler(() => false);
  electronSession.defaultSession.webRequest.onBeforeRequest((details, callback) =>
    callback({
      cancel:
        !details.url.startsWith('trax://app/') &&
        !details.url.startsWith('devtools://') &&
        !details.url.startsWith('blob:trax://app/'),
    }),
  );
  ipcMain.handle('trax:command', async (event, raw: unknown) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !event.senderFrame.url.startsWith('trax://app/')
    )
      throw new Error('Untrusted client.');
    if (JSON.stringify(raw)?.length > 100_000) throw new Error('Request exceeds limit.');
    const { command, payload } = commandSchema.parse(raw);
    const id = () => z.string().min(1).max(160).parse(payload);
    switch (command) {
      case 'set-mode': {
        const next = z.enum(['fixture', 'native']).parse(payload);
        if (engine.isBusy())
          throw new Error('Wait for the current task to finish before switching hosts.');
        const target = next === 'native' ? nativeEngine : fixtureEngine;
        await target.init();
        const snapshot = await target.snapshot();
        engine = target;
        mode = next;
        store.set('activeHostMode', mode);
        changed();
        return snapshot;
      }
      case 'set-native-roles': {
        if (mode !== 'native' || engine.isBusy())
          throw new Error(
            'Connect to Live and finish the active operation before assigning roles.',
          );
        const roles = z
          .record(
            z.string().min(1).max(200),
            z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal', 'unknown']),
          )
          .parse(payload);
        if (Object.keys(roles).length > 128) throw new Error('Too many role assignments.');
        await nativeHost.setRoles(roles as Record<string, Role>);
        changed();
        return engine.snapshot();
      }
      case 'approve-native-copy': {
        if (mode !== 'native' || engine.isBusy())
          throw new Error('Connect to Live before authorizing its working copy.');
        const before = await nativeHost.readObservation();
        if (!before.identity.savedPath)
          throw new Error('Save a separate working copy in Live first.');
        const chosen = await dialog.showOpenDialog(window, {
          title: 'Authorize a saved working copy',
          message:
            'Select the currently open working copy. Apply will authorize only the exact previewed task in this copy.',
          defaultPath: before.identity.savedPath,
          buttonLabel: 'Authorize this copy',
          properties: ['openFile'],
          filters: [{ name: 'Ableton Live working copy', extensions: ['als'] }],
        });
        if (chosen.canceled || !chosen.filePaths[0]) return false;
        const savedPath = await realpath(chosen.filePaths[0]);
        const after = await nativeHost.readObservation();
        if (
          after.sessionId !== before.sessionId ||
          after.connectionId !== before.connectionId ||
          savedPath !== after.identity.savedPath
        )
          throw new Error(
            'The selected file is not the currently observed Live session. No write authorization was saved.',
          );
        const info = await lstat(savedPath);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.size < 1 ||
          info.size > 64 * 1024 * 1024 ||
          extname(savedPath).toLowerCase() !== '.als'
        )
          throw new Error('The working copy must be a bounded regular Live set.');
        const copy = {
          savedPath,
          baselineSha256: createHash('sha256')
            .update(await readFile(savedPath))
            .digest('hex'),
        };
        await verifyNativeCopy(copy);
        const approved = (store.get<AuthorizedNativeCopy[]>('nativeApprovedSessions') ?? []).filter(
          (item) => item.savedPath !== savedPath,
        );
        store.set('nativeApprovedSessions', [...approved, copy]);
        return true;
      }
      case 'native-playback': {
        if (mode !== 'native') throw new Error('Actual Live playback requires native mode.');
        const request = z
          .object({
            action: z.enum(['start', 'stop', 'status']),
            taskId: z.string().min(1).max(160).optional(),
            range: z
              .object({
                start: z.number().min(0).max(1000000),
                end: z.number().min(0).max(1000000),
                unit: z.literal('beats'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .parse(payload);
        if (request.action === 'start') {
          const snapshot = await engine.snapshot();
          const plan = snapshot.plans.find(
            (candidate) =>
              candidate.taskId === request.taskId &&
              snapshot.tasks.some(
                (task) =>
                  task.planId === candidate.id &&
                  ['verified', 'auditioned', 'kept'].includes(task.status),
              ) &&
              [candidate.intent.source, candidate.intent.destination].some(
                (range) => range.start === request.range?.start && range.end === request.range?.end,
              ),
          );
          if (!plan)
            throw new Error(
              'Apply and check an arrangement change before playing it in Live. Play original works before Apply.',
            );
          nativePlaybackTaskId = plan.taskId;
        }
        if (request.taskId) nativePlaybackTaskId = request.taskId;
        if (!nativePlaybackTaskId)
          return {
            playing: false,
            completed: false,
            message: 'No Live playback has been started by this app.',
          };
        return nativeHost.playback(
          request.action,
          nativePlaybackTaskId,
          request.range as Range | undefined,
        );
      }
      case 'native-source-playback': {
        if (mode !== 'native')
          throw new Error('Playing the original in Live requires native mode.');
        const request = z
          .object({
            action: z.enum(['start', 'stop', 'status']),
            range: z
              .object({
                start: z.number().min(0).max(1000000),
                end: z.number().min(0).max(1000000),
                unit: z.literal('beats'),
              })
              .strict()
              .optional(),
          })
          .strict()
          .parse(payload);
        if (request.action === 'start' && engine.isBusy())
          throw new Error('Wait for the current task to finish before playing the original.');
        // The adapter re-reads Live, requires the authorized saved copy and a stopped transport,
        // and the bridge restores the cursor/loop state it changed. No music is edited.
        return nativeHost.previewPlayback(request.action, request.range as Range | undefined);
      }
      case 'native-selection-support': {
        if (mode !== 'native') throw new Error('Selection diagnostics require native mode.');
        // Tie the diagnostic to the session the app is currently showing.
        const observed = await nativeHost.readObservation();
        const support = await nativeHost.selectionSupport({
          connectionId: observed.connectionId,
          sessionId: observed.sessionId,
        });
        return {
          hostVersion: support.hostVersion,
          timeSelection: support.timeSelection,
          loopBrace: support.loopBrace,
          selectedTrack: support.selectedTrack,
          songViewPublicNames: support.songViewPublicNames,
          coverage: support.coverage,
        };
      }
      case 'snapshot':
        return engine.snapshot();
      case 'plan': {
        const result = await engine.plan(payload as ProducerIntent);
        changed();
        return result;
      }
      case 'plan-request': {
        const request = planRequestSchema.parse(payload);
        // One live request per window: a newer Preview supersedes the pending one, whose
        // interpreter is told to stop and whose reply registers nothing.
        const owner = event.sender.id;
        pendingPlanRequests.get(owner)?.controller.abort();
        const controller = new AbortController();
        pendingPlanRequests.set(owner, { requestId: request.requestId, controller });
        try {
          const interpreter = withTestDelay(await currentInterpreter());
          const result = await engine.planRequest(request, interpreter, controller.signal);
          changed();
          return result;
        } finally {
          if (pendingPlanRequests.get(owner)?.controller === controller)
            pendingPlanRequests.delete(owner);
        }
      }
      case 'cancel-plan-request': {
        const { requestId } = z
          .object({ requestId: z.string().min(1).max(80) })
          .strict()
          .parse(payload);
        const pending = pendingPlanRequests.get(event.sender.id);
        if (pending && pending.requestId === requestId) pending.controller.abort();
        return { cancelled: !!pending && pending.requestId === requestId };
      }
      case 'apply': {
        const pending = engine.apply(id());
        changed();
        try {
          return await pending;
        } finally {
          changed();
        }
      }
      case 'stop': {
        const result = await engine.stop(id());
        changed();
        return result;
      }
      case 'restore': {
        const result = await engine.restore(id());
        changed();
        return result;
      }
      case 'keep': {
        const result = await engine.keep(id());
        changed();
        return result;
      }
      case 'auditioned': {
        const taskId = id();
        if (mode === 'native') {
          const snapshot = await engine.snapshot();
          const task = snapshot.tasks.find((item) => item.id === taskId);
          const plan = snapshot.plans.find((item) => item.id === task?.planId);
          const playback = await nativeHost.playback('status', taskId);
          const range = playback.range as Range | undefined;
          if (
            !plan ||
            !playback.completed ||
            range?.start !== plan.intent.destination.start ||
            range?.end !== plan.intent.destination.end
          )
            throw new Error(
              'Complete actual Live playback of this candidate, then confirm that you listened.',
            );
        }
        const result = await engine.markAuditioned(taskId);
        changed();
        return result;
      }
      case 'choose-audio': {
        const chosen = await dialog.showOpenDialog(window, {
          title: 'Import local audio',
          properties: ['openFile'],
          filters: [{ name: 'WAV audio', extensions: ['wav'] }],
        });
        if (chosen.canceled || !chosen.filePaths[0]) return null;
        const grant = await grantAudio(chosen.filePaths[0], 'user-imported');
        grants.set(grant.id, grant);
        store.set('grants', [...grants.values()]);
        return publicFile(grant);
      }
      case 'read-audio': {
        const grant = grants.get(id());
        if (!grant) throw new Error('Choose this audio file before reading it.');
        return readGrantedAudio(grant);
      }
      case 'choose-folder': {
        const chosen = await dialog.showOpenDialog(window, {
          title: 'Choose one audio folder',
          properties: ['openDirectory'],
        });
        if (chosen.canceled || !chosen.filePaths[0]) return null;
        const found = await browseApprovedFolder(chosen.filePaths[0]);
        for (const grant of found.grants) grants.set(grant.id, grant);
        store.set('grants', [...grants.values()]);
        store.set('library', found.result);
        return found.result;
      }
      case 'catalog-status': {
        if (!catalogPath()) return null;
        const catalog = openCatalog();
        try {
          return catalog.summary();
        } finally {
          catalog.close();
        }
      }
      case 'choose-catalog': {
        const chosen = await dialog.showOpenDialog(window, {
          title: 'Connect a local sample catalog',
          properties: ['openFile'],
          filters: [{ name: 'TRAX sample catalog', extensions: ['sqlite'] }],
        });
        if (chosen.canceled || !chosen.filePaths[0]) return null;
        const path = await realpath(chosen.filePaths[0]);
        const catalog = new SampleCatalog(path, { readOnly: true });
        try {
          const summary = catalog.summary();
          store.set('catalogPath', path);
          return summary;
        } finally {
          catalog.close();
        }
      }
      case 'approve-catalog-folder': {
        const chosen = await dialog.showOpenDialog(window, {
          title: 'Allow audio reads inside this catalog folder',
          properties: ['openDirectory'],
        });
        if (chosen.canceled || !chosen.filePaths[0]) return false;
        const root = await realpath(chosen.filePaths[0]);
        const previous = store.get<string[]>('catalogApprovedRoots') ?? [];
        store.set('catalogApprovedRoots', [...new Set([...previous, root])].slice(-32));
        return true;
      }
      case 'catalog-search': {
        const query = catalogQuerySchema.parse(payload);
        const catalog = openCatalog();
        try {
          return catalog.search(query);
        } finally {
          catalog.close();
        }
      }
      case 'catalog-import': {
        const entryId = id(),
          catalog = openCatalog();
        try {
          const path = await catalog.resolveCatalogEntry(entryId);
          const grant = await grantAudio(path, 'approved-folder');
          if ((await catalog.resolveCatalogEntry(entryId)) !== grant.canonicalPath)
            throw new Error('Sample changed. Refresh its catalog.');
          grants.set(grant.id, grant);
          store.set('grants', [...grants.values()]);
          return publicFile(grant);
        } finally {
          catalog.close();
        }
      }
      case 'library':
        return store.get<LibraryResult>('library');
      case 'connection':
        return connection();
      case 'preferences':
        return store.get<ProjectPreferences>('preferences') ?? basePrefs;
      case 'save-preferences': {
        const prefs = preferencesSchema.parse(payload);
        store.set('preferences', prefs);
        return prefs;
      }
      case 'compact': {
        const compact = z.boolean().parse(payload);
        window.setMinimumSize(compact ? 480 : 900, 640);
        window.setSize(compact ? 520 : 1240, compact ? 760 : 850, true);
        store.set('compact', compact);
        return;
      }
      case 'provider-status':
        return providerStatus();
      case 'save-provider': {
        const input: ProviderSettingsInput = providerSettingsSchema.parse(payload);
        const { apiKey, clearKey, ...config } = input;
        if (clearKey) await writeCredential(null);
        else if (apiKey) await writeCredential(apiKey);
        store.set('provider-v1', config);
        providerRuntime = null;
        providerRuntimeTokens = null;
        return providerStatus();
      }
      case 'native-authorization': {
        if (mode !== 'native') return { savedPath: null, authorized: false };
        const observation = await nativeHost.readObservation();
        const savedPath = observation.identity.savedPath;
        const approved = (store.get<AuthorizedNativeCopy[]>('nativeApprovedSessions') ?? []).find(
          (item) => item.savedPath === savedPath,
        );
        let authorized = false;
        if (approved)
          try {
            await verifyNativeCopy(approved);
            authorized = true;
          } catch {
            authorized = false;
          }
        return { savedPath, authorized };
      }
      case 'export-fixture': {
        const chosen = await dialog.showSaveDialog(window, {
          title: 'Export fixture MIDI',
          defaultPath: 'TRAX passage.mid',
          filters: [{ name: 'Standard MIDI', extensions: ['mid'] }],
        });
        if (chosen.canceled || !chosen.filePath) return null;
        const value = exportSessionMidi((await engine.snapshot()).session);
        await writeFile(chosen.filePath, value);
        return { name: chosen.filePath.split('/').pop() };
      }
    }
  });
}
function createWindow() {
  window = new BrowserWindow({
    width: 1240,
    height: 850,
    minWidth: 900,
    minHeight: 640,
    title: 'TRAX Studio',
    backgroundColor: '#111315',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 20 },
    show: false,
    webPreferences: {
      preload: join(app.getAppPath(), 'dist-desktop/preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('trax://app/')) event.preventDefault();
  });
  // A pending plan request does not survive a reload, navigation or close of the renderer that
  // made it: the new renderer instance never sees it as active, so it must not register a plan.
  // The contents id is read once here: by the time 'destroyed' and 'closed' fire the window's
  // webContents is already gone, and reading it then throws inside the main process.
  const contentsId = window.webContents.id;
  const abortPending = () => {
    pendingPlanRequests.get(contentsId)?.controller.abort();
    pendingPlanRequests.delete(contentsId);
  };
  window.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) abortPending();
  });
  window.webContents.on('destroyed', abortPending);
  window.on('closed', () => {
    abortPending();
    window = null;
  });
  window.once('ready-to-show', () => window?.show());
  void window.loadURL('trax://app/index.html');
}
if (primaryInstance)
  app
    .whenReady()
    .then(async () => {
      await mkdir(app.getPath('userData'), { recursive: true });
      await initialize();
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: 'TRAX Studio',
            submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }],
          },
          {
            label: 'Edit',
            submenu: [
              { role: 'undo' },
              { role: 'redo' },
              { type: 'separator' },
              { role: 'cut' },
              { role: 'copy' },
              { role: 'paste' },
              { role: 'selectAll' },
            ],
          },
          { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }] },
        ]),
      );
      createWindow();
      app.on('activate', () => {
        if (!window) createWindow();
      });
    })
    .catch(async (error: unknown) => {
      console.error('TRAX startup failed:', error);
      dialog.showErrorBox(
        'TRAX could not start',
        error instanceof Error ? error.message : 'Unknown startup error',
      );
      app.quit();
    });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => store?.close());
