import {
  _electron as electron,
  test as base,
  expect,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { EngineSnapshot, TaskStatus } from '../../src/contracts';

export class Studio {
  app!: ElectronApplication;
  page!: Page;
  readonly errors: string[] = [];
  readonly consoleWarnings: string[] = [];
  /** Main-process stderr of the current launch; uncaught exceptions arrive here marked. */
  readonly mainLog: string[] = [];
  exitCode: number | null = null;
  private running = false;
  constructor(readonly dataDir: string) {}
  async start(): Promise<void> {
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string',
      ),
    );
    env.TRAX_DATA_DIR = this.dataDir;
    delete env.ELECTRON_RUN_AS_NODE;
    this.app = await electron.launch({ args: [resolve('.')], env, timeout: 45_000 });
    this.running = true;
    this.exitCode = null;
    this.mainLog.length = 0;
    this.app.process().stderr?.on('data', (chunk) => this.mainLog.push(String(chunk)));
    // Electron answers a main-process exception with a modal dialog that keeps the process alive.
    // Under test the exception is written to stderr instead, so the suite fails with its stack
    // (the window-close handler regression shipped past a green suite because the dialog only
    // hung the teardown).
    await this.app.evaluate(() => {
      process.on('uncaughtException', (error) => {
        process.stderr.write(`MAIN_UNCAUGHT ${error.stack ?? String(error)}\n`);
      });
    });
    this.page = await this.app.firstWindow({ timeout: 30_000 });
    this.page.on('pageerror', (error) => this.errors.push(error.message));
    this.page.on('console', (message) => {
      if (['warning', 'error'].includes(message.type())) this.consoleWarnings.push(message.text());
    });
    await expect(
      this.page.getByRole('heading', { name: 'Loops to Arrangement', exact: true }),
    ).toBeVisible();
  }
  /** Secondary views live behind the More menu; the three primary tabs are direct. */
  async open(view: 'Audio' | 'Production knowledge' | 'Ableton connection'): Promise<void> {
    await this.page.getByRole('button', { name: 'More', exact: true }).click();
    await this.page.getByRole('menuitem', { name: view, exact: true }).click();
  }
  /** Advanced fields live in a collapsed More options section of the setup panel. */
  async moreOptions(): Promise<void> {
    const details = this.page.locator('details.more-options');
    if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open)))
      await details.locator('> summary').click();
  }
  /** Main-process exceptions since launch, each with its stack. */
  mainErrors(): string[] {
    return this.mainLog
      .join('')
      .split('MAIN_UNCAUGHT ')
      .slice(1)
      .map((entry) => entry.split('\n').slice(0, 12).join('\n').trim());
  }
  /** Closes the app and waits for the process to exit; a hang fails fast with the main log. */
  async close(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const child = this.app.process();
    const exited = new Promise<number | null>((done) => {
      if (child.exitCode !== null) done(child.exitCode);
      else child.once('exit', (code) => done(code));
    });
    const outcome = await Promise.race([
      this.app.close().then(() => exited),
      new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 20_000)),
    ]);
    if (outcome === 'timeout') {
      child.kill('SIGKILL');
      throw new Error(`Electron did not exit within 20 s of close.\n${this.mainLog.join('')}`);
    }
    this.exitCode = outcome;
  }
  async restart(): Promise<void> {
    await this.close();
    expect(this.mainErrors(), 'Main-process exceptions before restart').toEqual([]);
    expect(this.exitCode, 'Electron exit code before restart').toBe(0);
    await this.start();
  }
  async snapshot(): Promise<EngineSnapshot> {
    return this.page.evaluate(() => window.trax.snapshot());
  }
  async status(status: TaskStatus): Promise<void> {
    await expect
      .poll(async () => (await this.snapshot()).tasks.at(-1)?.status, { timeout: 20_000 })
      .toBe(status);
  }
  async preview(): Promise<void> {
    await this.page.getByRole('button', { name: 'Preview arrangement' }).click();
    await expect(this.page.getByTestId('proposal')).toBeVisible();
  }
  async apply(): Promise<void> {
    await this.page.getByRole('button', { name: /Apply to demo project/ }).click();
    await this.status('verified');
  }
  async changeSetup(): Promise<void> {
    await this.page.getByRole('button', { name: 'Change setup' }).click();
  }
  async openDialog(path: string): Promise<void> {
    await this.app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, path);
  }
  async saveDialog(path: string): Promise<void> {
    await this.app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    }, path);
  }
}
export const test = base.extend<{ studio: Studio }>({
  studio: async ({}, use, testInfo) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'trax-ui-'));
    const studio = new Studio(dataDir);
    try {
      await studio.start();
      await use(studio);
      expect(studio.errors, 'Unexpected renderer exceptions').toEqual([]);
      await studio.close();
      expect(studio.mainErrors(), 'Unexpected main-process exceptions').toEqual([]);
      expect(studio.exitCode, 'Electron exit code at close').toBe(0);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus && studio.page && !studio.page.isClosed()) {
        await studio.page
          .screenshot({ path: testInfo.outputPath('failure.png'), fullPage: true })
          .catch(() => {});
        await writeFile(
          testInfo.outputPath('renderer-log.json'),
          JSON.stringify({ errors: studio.errors, warnings: studio.consoleWarnings }, null, 2),
        ).catch(() => {});
      }
      await studio.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  },
});
export { expect };

/** Independent PCM16 fixture: quarter-second sine, no source-media dependencies. */
export async function writeTone(path: string, frequency = 440): Promise<void> {
  const rate = 22050,
    frames = Math.round(rate * 0.25),
    bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++)
    bytes.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * frequency * i) / rate) * 3276.7),
      44 + i * 2,
    );
  await writeFile(path, bytes);
}
export async function readMidiHeader(
  path: string,
): Promise<{ format: number; tracks: number; division: number; bytes: number }> {
  const data = await readFile(path);
  expect(data.subarray(0, 4).toString()).toBe('MThd');
  expect(data.readUInt32BE(4)).toBe(6);
  return {
    format: data.readUInt16BE(8),
    tracks: data.readUInt16BE(10),
    division: data.readUInt16BE(12),
    bytes: data.length,
  };
}
