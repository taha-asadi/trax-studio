import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFixtureSession, defaultIntent } from '../src/engine';
import {
  buildAssistantContext,
  interpretAssistantProposal,
} from '../src/interaction/assistant-context';
import { createTraxMcpServer, proposalPath, validateProposal } from '../src/interaction/mcp-server';

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'trax-mcp-'));
  const session = createFixtureSession();
  const baseIntent = { ...defaultIntent(session), variations: [] };
  const context = buildAssistantContext(
    { session, baseIntent },
    {
      requestId: 'req_test1',
      goal: 'Make a 16 bar intro',
      shareTrackNames: false,
      destinationDerived: true,
    },
  );
  const contextPath = join(directory, 'context.json');
  await writeFile(contextPath, JSON.stringify(context));
  const proposals = join(directory, 'proposals');
  const server = createTraxMcpServer({ contextPath, proposalsDirectory: proposals });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-assistant', version: '0.0.0' });
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      content: { type: string; text: string }[];
    };
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  };
  return {
    directory,
    session,
    baseIntent,
    context,
    proposals,
    client,
    call,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

describe('TRAX MCP server', () => {
  it('exposes exactly four narrow tools and a context without names, paths or notes', async () => {
    const h = await harness();
    try {
      const tools = (await h.client.listTools()).tools.map((t) => t.name).sort();
      expect(tools).toEqual(['trax_context', 'trax_guidance', 'trax_propose', 'trax_status']);
      const context = await h.call('trax_context');
      expect(context.requestId).toBe('req_test1');
      expect(context.goal).toBe('Make a 16 bar intro');
      const tracks = context.tracks as { ref: string; label: string; part: string }[];
      expect(tracks).toHaveLength(6);
      expect(tracks.map((t) => t.label)).toEqual([
        'Track 1',
        'Track 2',
        'Track 3',
        'Track 4',
        'Track 5',
        'Track 6',
      ]);
      expect(tracks.map((t) => t.part)).toEqual(['kick', 'bass', 'lead', 'hats', 'pad', 'fx']);
      const text = JSON.stringify(context);
      expect(text).not.toMatch(/Foundation|Users\/|\.als|"notes":\[/);
      const guidance = await h.call('trax_guidance');
      expect((guidance.guidance as unknown[]).length).toBeGreaterThan(0);
      expect(await h.call('trax_status')).toEqual({ requestId: 'req_test1', recorded: false });
    } finally {
      await h.cleanup();
    }
  });
  it('records a valid proposal with a verdict and no authority, and rejects invalid ones', async () => {
    const h = await harness();
    try {
      const rejected = await h.call('trax_propose', {
        workflow: 'intro',
        layerChanges: [{ trackRef: 't9', choice: 'enter_later' }],
      });
      expect(rejected).toMatchObject({ recorded: true, accepted: false });
      expect((rejected.reasons as string[])[0]).toContain('Unknown track ref t9');
      const accepted = await h.call('trax_propose', {
        workflow: 'intro',
        destinationBars: 16,
        layerChanges: [{ trackRef: 't4', choice: 'enter_later', afterPasses: 1 }],
        keepRoles: ['lead'],
        note: 'Hats arrive on the second pass; the lead stays throughout.',
      });
      expect(accepted).toMatchObject({ recorded: true, accepted: true, reasons: [] });
      expect(accepted.authority).toContain('none');
      const record = JSON.parse(await readFile(proposalPath(h.proposals, 'req_test1'), 'utf8'));
      expect(record.schema).toBe('trax.assistant-proposal.v1');
      expect(record.validation.accepted).toBe(true);
      const status = await h.call('trax_status');
      expect(status).toMatchObject({ recorded: true, validation: { accepted: true } });
      // A question and a plan together are refused; extra fields are refused.
      expect(
        validateProposal(h.context, {
          workflow: 'intro',
          destinationBars: 8,
          question: 'Which layer?',
        }).accepted,
      ).toBe(false);
      expect(validateProposal(h.context, { workflow: 'intro', applyNow: true }).accepted).toBe(
        false,
      );
      expect(
        validateProposal(h.context, { workflow: 'intro', guidanceIds: ['made-up'] }).reasons[0],
      ).toContain('not offered');
    } finally {
      await h.cleanup();
    }
  });
  it('maps an accepted proposal back into a bounded intent without touching protections', async () => {
    const h = await harness();
    try {
      const interpretation = interpretAssistantProposal(
        {
          workflow: 'intro',
          destinationBars: 16,
          layerChanges: [
            { trackRef: 't4', choice: 'enter_later', afterPasses: 1 },
            { trackRef: 't1', choice: 'withhold_all' },
          ],
          keepRoles: ['lead'],
          note: 'Hats after the first pass.',
        },
        { session: h.session, baseIntent: h.baseIntent },
        'official-assistant',
      );
      expect(interpretation.status).toBe('ready');
      expect(interpretation.mode).toBe('official-assistant');
      const intent = interpretation.intent!;
      expect(intent.workflow).toBe('intro');
      expect(intent.destination.end - intent.destination.start).toBe(64);
      // The hats enter on the second pass; the kick is protected so its withhold request was ignored.
      expect(intent.variations).toEqual([{ trackId: 'hats', omitPasses: [0] }]);
      expect(intent.protectedTrackIds).toEqual(expect.arrayContaining(['kick', 'bass', 'lead']));
      expect(interpretation.explanation).toContain('Hats after the first pass.');
      // A drum part that may carry the kick, or a track another track depends on, is kept even
      // when a route asks to withhold it, and the proposal says so.
      const mixed = createFixtureSession();
      const drums = mixed.tracks.find((t) => t.id === 'hats')!;
      drums.name = 'Drums - Main';
      drums.role = 'percussion';
      drums.roleSource = 'observed';
      mixed.tracks.find((t) => t.id === 'pad')!.routing.sidechainSourceId = 'fx';
      const guarded = interpretAssistantProposal(
        {
          workflow: 'intro',
          destinationBars: 16,
          layerChanges: [
            { trackRef: 't4', choice: 'enter_later' },
            { trackRef: 't6', choice: 'withhold_all' },
          ],
        },
        { session: mixed, baseIntent: { ...defaultIntent(mixed), variations: [] } },
        'local-model',
      );
      expect(guarded.status).toBe('ready');
      expect(guarded.intent?.variations).toEqual([]);
      expect(guarded.explanation).toContain('may carry the kick');
      expect(guarded.explanation).toContain('drives');
      const question = interpretAssistantProposal(
        { workflow: 'develop', question: 'Should the vocal stay silent in the intro?' },
        { session: h.session, baseIntent: h.baseIntent },
        'local-model',
      );
      expect(question.status).toBe('needs_clarification');
      expect(question.question).toContain('vocal');
    } finally {
      await h.cleanup();
    }
  });
});
