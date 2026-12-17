/**
 * TRAX first-party MCP server (stdio).
 *
 * Four narrow tools for an external assistant such as the official Claude Code client:
 *   trax_context   read the permitted working-context summary TRAX prepared for this request
 *   trax_guidance  read the relevant, permitted production guidance for that context
 *   trax_propose   submit one structured proposal; TRAX validates it and records the verdict
 *   trax_status    read the recorded proposal and its validation verdict
 *
 * The server never touches Live, files outside the two paths TRAX hands it, or the network.
 * Writing a proposal is not authority to apply it: the desktop validates the recorded proposal
 * again through the same bounded rules as every other route, and only the producer applies.
 * Nothing but MCP frames goes to stdout; diagnostics go to stderr.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const TRAX_MCP_SERVER_NAME = 'trax';
export const TRAX_MCP_SERVER_VERSION = '0.5.1';

/** The permitted context TRAX writes for one request. No paths, no audio, no raw notes. */
export interface AssistantContext {
  schema: 'trax.assistant-context.v1';
  requestId: string;
  goal: string;
  tempo: number;
  meter: { numerator: number; denominator: number };
  region: { startBar: number; bars: number; summary: string };
  destination: { startBar: number; bars: number; derived: boolean };
  tracks: {
    ref: string;
    /** The track name only when the producer allowed names to be shared; otherwise a neutral label. */
    label: string;
    part: string;
    confidence: string;
    kinds: string[];
    included: boolean;
    reason?: string;
    dependency: boolean;
  }[];
  capabilities: { midi: boolean; audio: boolean; automation: boolean; maxBars: number };
  allowedOutput: {
    workflow: string[];
    optionalIntegerFields: string[];
    layerChoices: string[];
    maxBars: number;
  };
  guidance: { id: string; title: string; reason: string; sourceIds: string[] }[];
}
export const proposalSchema = z
  .object({
    workflow: z.enum(['develop', 'intro', 'outro', 'contrast']),
    destinationBars: z.number().int().min(1).max(128).optional(),
    sourceBars: z.number().int().min(1).max(128).optional(),
    destinationBar: z.number().int().min(1).max(4096).optional(),
    hatEntryPass: z.number().int().min(1).max(16).optional(),
    /** Layer choices by track ref; TRAX maps refs back to tracks and checks protections. */
    layerChanges: z
      .array(
        z
          .object({
            trackRef: z.string().min(1).max(40),
            choice: z.enum(['keep', 'enter_later', 'exit_final', 'withhold_all']),
            afterPasses: z.number().int().min(1).max(16).optional(),
          })
          .strict(),
      )
      .max(16)
      .optional(),
    keepRoles: z
      .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
      .max(8)
      .optional(),
    /** A single question when the request cannot be resolved without the producer. */
    question: z.string().max(300).optional(),
    /** One or two sentences for the producer, no marketing. */
    note: z.string().max(400).optional(),
    guidanceIds: z.array(z.string().max(40)).max(8).optional(),
  })
  .strict();
export type AssistantProposal = z.infer<typeof proposalSchema>;
export interface RecordedProposal {
  schema: 'trax.assistant-proposal.v1';
  requestId: string;
  recordedAt: string;
  proposal: AssistantProposal;
  validation: { accepted: boolean; reasons: string[] };
}

export function readContext(path: string): AssistantContext {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as AssistantContext;
  if (parsed.schema !== 'trax.assistant-context.v1' || typeof parsed.requestId !== 'string')
    throw new Error('The TRAX context file is not a v1 assistant context.');
  return parsed;
}
/** Structural validation only; the desktop applies the bounded musical rules afterwards. */
export function validateProposal(
  context: AssistantContext,
  input: unknown,
): { accepted: boolean; reasons: string[]; proposal?: AssistantProposal } {
  const parsed = proposalSchema.safeParse(input);
  if (!parsed.success)
    return {
      accepted: false,
      reasons: parsed.error.issues
        .slice(0, 6)
        .map((issue) => `${issue.path.join('.') || 'proposal'}: ${issue.message}`),
    };
  const proposal = parsed.data;
  const reasons: string[] = [];
  const refs = new Set(context.tracks.map((t) => t.ref));
  for (const change of proposal.layerChanges ?? [])
    if (!refs.has(change.trackRef)) reasons.push(`Unknown track ref ${change.trackRef}.`);
  if (proposal.destinationBars && proposal.destinationBars > context.allowedOutput.maxBars)
    reasons.push(`destinationBars exceeds ${context.allowedOutput.maxBars}.`);
  if (proposal.sourceBars && proposal.sourceBars > context.allowedOutput.maxBars)
    reasons.push(`sourceBars exceeds ${context.allowedOutput.maxBars}.`);
  if (proposal.question && (proposal.layerChanges?.length || proposal.destinationBars))
    reasons.push('A question and a concrete plan cannot be submitted together.');
  const knownGuidance = new Set(context.guidance.map((g) => g.id));
  for (const id of proposal.guidanceIds ?? [])
    if (!knownGuidance.has(id)) reasons.push(`Guidance ${id} was not offered for this context.`);
  return { accepted: reasons.length === 0, reasons, proposal };
}

export function proposalPath(directory: string, requestId: string): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) throw new Error('Invalid request id.');
  return join(directory, `${requestId}.json`);
}

export function createTraxMcpServer(options: { contextPath: string; proposalsDirectory: string }) {
  const server = new McpServer({ name: TRAX_MCP_SERVER_NAME, version: TRAX_MCP_SERVER_VERSION });
  const context = () => readContext(options.contextPath);
  const text = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }],
  });
  server.registerTool(
    'trax_context',
    {
      title: 'Working context',
      description:
        'The producer’s current working region in Ableton Live as TRAX prepared it: goal, tempo, meter, region and destination in bars, the tracks that matter with their inferred parts and copy state, and what the app can do. Read this first. It contains no audio, files or raw notes.',
      inputSchema: {},
    },
    async () => {
      const c = context();
      return text({
        requestId: c.requestId,
        goal: c.goal,
        tempo: c.tempo,
        meter: c.meter,
        region: c.region,
        destination: c.destination,
        tracks: c.tracks,
        capabilities: c.capabilities,
        allowedOutput: c.allowedOutput,
      });
    },
  );
  server.registerTool(
    'trax_guidance',
    {
      title: 'Relevant guidance',
      description:
        'Production guidance TRAX selected for this context from its imported teaching patterns, with source identifiers. Cite the ids you actually used in guidanceIds.',
      inputSchema: {},
    },
    async () => text({ requestId: context().requestId, guidance: context().guidance }),
  );
  server.registerTool(
    'trax_propose',
    {
      title: 'Submit a proposal',
      description:
        'Submit exactly one structured proposal for this request. TRAX validates it and records the verdict; the producer decides whether it is previewed and applied. Use question when the request cannot be resolved without the producer. Never propose changes to notes, sounds, files or protections.',
      inputSchema: {
        workflow: z.enum(['develop', 'intro', 'outro', 'contrast']),
        destinationBars: z.number().int().min(1).max(128).optional(),
        sourceBars: z.number().int().min(1).max(128).optional(),
        destinationBar: z.number().int().min(1).max(4096).optional(),
        hatEntryPass: z.number().int().min(1).max(16).optional(),
        layerChanges: z
          .array(
            z.object({
              trackRef: z.string().min(1).max(40),
              choice: z.enum(['keep', 'enter_later', 'exit_final', 'withhold_all']),
              afterPasses: z.number().int().min(1).max(16).optional(),
            }),
          )
          .max(16)
          .optional(),
        keepRoles: z
          .array(z.enum(['kick', 'bass', 'lead', 'hats', 'percussion', 'pad', 'fx', 'vocal']))
          .max(8)
          .optional(),
        question: z.string().max(300).optional(),
        note: z.string().max(400).optional(),
        guidanceIds: z.array(z.string().max(40)).max(8).optional(),
      },
    },
    async (input) => {
      const c = context();
      const verdict = validateProposal(c, input);
      mkdirSync(options.proposalsDirectory, { recursive: true, mode: 0o700 });
      const record: RecordedProposal = {
        schema: 'trax.assistant-proposal.v1',
        requestId: c.requestId,
        recordedAt: new Date().toISOString(),
        proposal: verdict.proposal ?? (input as AssistantProposal),
        validation: { accepted: verdict.accepted, reasons: verdict.reasons },
      };
      writeFileSync(
        proposalPath(options.proposalsDirectory, c.requestId),
        JSON.stringify(record, null, 1),
        { mode: 0o600 },
      );
      return text({
        recorded: true,
        accepted: verdict.accepted,
        reasons: verdict.reasons,
        authority: 'none: TRAX previews and the producer applies',
      });
    },
  );
  server.registerTool(
    'trax_status',
    {
      title: 'Proposal status',
      description: 'Whether a proposal was recorded for this request and how TRAX validated it.',
      inputSchema: {},
    },
    async () => {
      const c = context();
      const path = proposalPath(options.proposalsDirectory, c.requestId);
      if (!existsSync(path)) return text({ requestId: c.requestId, recorded: false });
      const record = JSON.parse(readFileSync(path, 'utf8')) as RecordedProposal;
      return text({
        requestId: c.requestId,
        recorded: true,
        validation: record.validation,
        proposal: record.proposal,
      });
    },
  );
  return server;
}

export async function runTraxMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const contextPath = env.TRAX_MCP_CONTEXT;
  const proposalsDirectory = env.TRAX_MCP_PROPOSALS;
  if (!contextPath || !proposalsDirectory) {
    process.stderr.write('TRAX_MCP_CONTEXT and TRAX_MCP_PROPOSALS are required.\n');
    process.exit(2);
  }
  const server = createTraxMcpServer({
    contextPath: resolve(contextPath),
    proposalsDirectory: resolve(proposalsDirectory),
  });
  await server.connect(new StdioServerTransport());
}

const entry = process.argv[1] ?? '';
if (/mcp-server\.(cjs|mjs|js|ts)$/.test(entry) && !process.env.TRAX_MCP_NO_AUTORUN)
  void runTraxMcpServer().catch((error) => {
    process.stderr.write(
      `TRAX MCP server failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
