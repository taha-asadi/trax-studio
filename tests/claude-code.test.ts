import { describe, expect, it } from 'vitest';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFixtureSession, defaultIntent } from '../src/engine';
import { childEnvironment, createClaudeCodeRoute } from '../src/interaction/claude-code';

/**
 * A stand-in for the official client binary: it reads the --mcp-config it was given, writes a
 * proposal exactly where TRAX's MCP server would, and prints a print-mode JSON result. It proves
 * the app-side contract (arguments, environment, files, parsing, timeouts), not model behaviour.
 */
async function fakeClient(
  directory: string,
  behaviour: 'propose' | 'question' | 'silent' | 'hang' | 'fail',
) {
  const path = join(directory, 'fake-claude.mjs');
  await writeFile(
    path,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const behaviour = ${JSON.stringify(behaviour)};
const configIndex = args.indexOf('--mcp-config');
const config = JSON.parse(readFileSync(args[configIndex + 1], 'utf8'));
const env = config.mcpServers.trax.env;
const context = JSON.parse(readFileSync(env.TRAX_MCP_CONTEXT, 'utf8'));
writeFileSync(join(process.cwd(), 'seen-args.json'), JSON.stringify({ args, env: Object.keys(process.env).filter((k) => /ANTHROPIC|CLAUDE_CODE/.test(k)) }));
if (behaviour === 'hang') { setTimeout(() => {}, 60000); }
else {
  if (behaviour === 'propose' || behaviour === 'question') {
    mkdirSync(env.TRAX_MCP_PROPOSALS, { recursive: true });
    const proposal = behaviour === 'propose'
      ? { workflow: 'intro', destinationBars: 16, layerChanges: [{ trackRef: 't4', choice: 'enter_later' }], note: 'Hats join on the second pass.' }
      : { workflow: 'develop', question: 'Should the lead stay throughout?' };
    writeFileSync(join(env.TRAX_MCP_PROPOSALS, context.requestId + '.json'), JSON.stringify({ schema: 'trax.assistant-proposal.v1', requestId: context.requestId, recordedAt: new Date().toISOString(), proposal, validation: { accepted: true, reasons: [] } }));
  }
  process.stdout.write(JSON.stringify({ type: 'result', result: 'Proposed an intro with the hats entering on the second pass.', session_id: 'fake-session', num_turns: 4, total_cost_usd: 0 }) + '\\n');
  process.exit(behaviour === 'fail' ? 1 : 0);
}
`,
  );
  await chmod(path, 0o755);
  return path;
}

describe('official assistant route (app side)', () => {
  it('runs the client with a scrubbed environment, only TRAX tools, and reads back the recorded proposal', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trax-claude-'));
    try {
      const command = await fakeClient(directory, 'propose');
      process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
      process.env.CLAUDE_CODE_SESSION_ID = 'parent-session';
      const route = createClaudeCodeRoute({
        command,
        workingDirectory: directory,
        server: { command: 'node', args: ['dist-desktop/mcp-server.cjs'] },
        model: 'sonnet',
        shareTrackNames: false,
        timeoutMs: 20000,
      });
      const session = createFixtureSession();
      const baseIntent = { ...defaultIntent(session), variations: [] };
      const result = await route.interpret('Make a 16 bar intro', { session, baseIntent });
      expect(result.evidence.exitCode).toBe(0);
      expect(result.evidence.recorded).toBe(true);
      expect(result.evidence.accepted).toBe(true);
      expect(result.evidence.numTurns).toBe(4);
      expect(result.interpretation.status).toBe('ready');
      expect(result.interpretation.mode).toBe('official-assistant');
      expect(result.interpretation.intent?.variations).toEqual([
        { trackId: 'hats', omitPasses: [0] },
      ]);
      const seen = JSON.parse(await readFile(join(directory, 'seen-args.json'), 'utf8')) as {
        args: string[];
        env: string[];
      };
      expect(seen.args).toEqual(
        expect.arrayContaining([
          '-p',
          '--output-format',
          'json',
          '--permission-mode',
          'dontAsk',
          '--allowedTools',
          'mcp__trax__*',
          '--strict-mcp-config',
          '--no-session-persistence',
          '--model',
          'sonnet',
        ]),
      );
      expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('');
      expect(seen.env).toEqual(['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.CLAUDE_CODE_SESSION_ID;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('returns a question, a stated failure, or a timeout instead of a guess', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trax-claude-'));
    try {
      const session = createFixtureSession();
      const baseIntent = { ...defaultIntent(session), variations: [] };
      const make = async (behaviour: 'question' | 'silent' | 'hang' | 'fail', timeoutMs = 20000) =>
        createClaudeCodeRoute({
          command: await fakeClient(directory, behaviour),
          workingDirectory: directory,
          server: { command: 'node', args: ['x'] },
          model: 'sonnet',
          shareTrackNames: true,
          timeoutMs,
        }).interpret('Do something', { session, baseIntent });
      const question = await make('question');
      expect(question.interpretation.status).toBe('needs_clarification');
      expect(question.interpretation.question).toContain('lead');
      const silent = await make('silent');
      expect(silent.interpretation.status).toBe('unsupported');
      expect(silent.interpretation.explanation).toContain('without recording a proposal');
      const failed = await make('fail');
      expect(failed.interpretation.explanation).toContain('exited with code 1');
      const started = Date.now();
      const hung = await make('hang', 1500);
      expect(Date.now() - started).toBeLessThan(15000);
      expect(hung.interpretation.explanation).toContain('cancelled or timed out');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('never forwards provider keys, tokens, base URLs or host session variables', () => {
    const env = childEnvironment({
      PATH: '/usr/bin',
      HOME: '/Users/x',
      ANTHROPIC_API_KEY: 'k',
      ANTHROPIC_BASE_URL: 'https://proxy',
      CLAUDE_CODE_OAUTH_TOKEN: 't',
      CLAUDE_CODE_SESSION_ID: 's',
      CLAUDECODE: '1',
    });
    expect(Object.keys(env).sort()).toEqual([
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'HOME',
      'PATH',
    ]);
  });
});
