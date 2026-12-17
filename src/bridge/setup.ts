/** Main-process setup helpers. Never edits Live preferences or activates a control surface. */
import { lstat, mkdir, realpath, readFile, writeFile, rename, rm, readdir } from 'node:fs/promises';
import { join, resolve, relative, dirname, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { BridgeInstallOptions, BridgeInstallReceipt, BridgeSetupStatus } from './types';

export const SCRIPT_NAME = 'TRAX_Companion_v1';
const MARKER = '.trax-install.json';
const LEGACY_FILES = ['__init__.py', 'protocol.py', 'reader.py', 'surface.py'] as const;
const PROOF_FILES = [...LEGACY_FILES, 'native_test.py'] as const;
const FILES = [...PROOF_FILES, 'native_passage.py'] as const;
type FileRecord = BridgeInstallReceipt['files'][number];
const SETUP_STEPS = [
  'When your current Live work is safely saved, use Live Settings → Link, Tempo & MIDI → Control Surface and select TRAX_Companion_v1. Keep Input and Output set to None.',
  'If TRAX is absent from that list, close and reopen Live yourself after saving your work. TRAX never closes or replaces a set for you.',
  'Reconnect from the TRAX app to inspect bounded session metadata. General Live editing is not enabled in the app.',
  'Internal native validation is separate from app editing. It requires an explicitly authorized, separately saved disposable set with confirmed identity, bounded additive changes, readback and targeted restoration.',
];
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const exists = async (path: string) => {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};
async function plainDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('An absolute, confirmed directory is required.');
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error('Setup does not follow symbolic-link directories.');
  const canonical = await realpath(path);
  if (canonical !== resolve(path)) throw new Error('Setup requires a canonical directory path.');
  return canonical;
}
function knownFiles(value: unknown): value is FileRecord[] {
  if (!Array.isArray(value)) return false;
  const expected =
    value.length === LEGACY_FILES.length
      ? LEGACY_FILES
      : value.length === PROOF_FILES.length
        ? PROOF_FILES
        : FILES;
  return (
    value.length === expected.length &&
    value.every(
      (file) =>
        file !== null &&
        typeof file === 'object' &&
        typeof file.name === 'string' &&
        typeof file.sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(file.sha256),
    ) &&
    expected.every((name) => value.filter((file) => file.name === name).length === 1)
  );
}
async function readManagedFiles(target: string): Promise<FileRecord[] | null> {
  try {
    const markerInfo = await lstat(join(target, MARKER));
    if (markerInfo.isSymbolicLink() || !markerInfo.isFile() || markerInfo.size > 16384) return null;
    const value = JSON.parse(await readFile(join(target, MARKER), 'utf8'));
    return value.product === 'TRAX first-party companion' &&
      value.script === SCRIPT_NAME &&
      value.version === 1 &&
      knownFiles(value.files)
      ? value.files
      : null;
  } catch {
    return null;
  }
}
async function verifyManagedFiles(target: string): Promise<FileRecord[]> {
  const files = await readManagedFiles(target);
  if (!files) throw new Error('An existing unmanaged TRAX script folder will not be overwritten.');
  const names = files.map((file) => file.name);
  const entries = await readdir(target);
  if (entries.some((name) => ![...names, MARKER, '__pycache__'].includes(name)))
    throw new Error(
      'Existing TRAX folder contains unknown files; preserve it and resolve setup manually.',
    );
  for (const file of files) {
    const info = await lstat(join(target, file.name));
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size > 262144 ||
      sha(await readFile(join(target, file.name))) !== file.sha256
    )
      throw new Error('Existing TRAX script was changed; setup will not overwrite it.');
  }
  if (entries.includes('__pycache__')) {
    const cache = join(target, '__pycache__');
    const cacheInfo = await lstat(cache);
    if (cacheInfo.isSymbolicLink() || !cacheInfo.isDirectory())
      throw new Error('Unexpected linked bytecode directory.');
    for (const file of await readdir(cache)) {
      const match =
        /^(?<module>__init__|protocol|reader|surface|native_test|native_passage)\.cpython-\d+\.pyc$/.exec(
          file,
        );
      const info = await lstat(join(cache, file));
      if (
        !match ||
        !names.includes(`${match.groups?.module}.py`) ||
        info.isSymbolicLink() ||
        !info.isFile()
      )
        throw new Error('Unexpected bytecode file.');
    }
  }
  return files;
}
export async function getBridgeSetupStatus(userLibraryPath: string): Promise<BridgeSetupStatus> {
  try {
    const library = await plainDirectory(userLibraryPath);
    const remote = join(library, 'Remote Scripts');
    if (!(await exists(remote)))
      return {
        installed: false,
        markerValid: false,
        message: 'The first-party TRAX control surface is not installed.',
        steps: SETUP_STEPS,
      };
    await plainDirectory(remote);
    const target = join(remote, SCRIPT_NAME);
    if (!(await exists(target)))
      return {
        installed: false,
        markerValid: false,
        message: 'The first-party TRAX control surface is not installed.',
        steps: SETUP_STEPS,
      };
    await plainDirectory(target);
    let valid = true;
    try {
      await verifyManagedFiles(target);
    } catch {
      valid = false;
    }
    return {
      installed: true,
      markerValid: valid,
      message: valid
        ? 'First-party script installed. Activation must be completed in Live after saving your work.'
        : 'Existing script differs from its install record; setup will preserve it.',
      steps: SETUP_STEPS,
    };
  } catch {
    return {
      installed: false,
      markerValid: false,
      message: 'The selected User Library could not be verified safely.',
      steps: SETUP_STEPS,
    };
  }
}

export async function installBridge(options: BridgeInstallOptions): Promise<BridgeInstallReceipt> {
  const source = await plainDirectory(options.sourceDirectory);
  const library = await plainDirectory(options.userLibraryPath);
  const backupRoot = await plainDirectory(options.backupDirectory);
  const remote = join(library, 'Remote Scripts');
  if (!(await exists(remote))) await mkdir(remote, { mode: 0o755 });
  await plainDirectory(remote);
  const target = join(remote, SCRIPT_NAME);
  const priorExisted = await exists(target);
  if (priorExisted) {
    await plainDirectory(target);
    await verifyManagedFiles(target);
  }
  const id = randomUUID();
  const stage = join(remote, `.${SCRIPT_NAME}-${id}.staging`);
  const backupPath = priorExisted ? join(backupRoot, `${SCRIPT_NAME}-${id}.backup`) : null;
  const manifestPath = join(backupRoot, `bridge-install-${id}.json`);
  const files: BridgeInstallReceipt['files'] = [];
  await mkdir(stage, { mode: 0o755 });
  let movedOld = false;
  let installedNew = false;
  try {
    for (const name of FILES) {
      const sourceFile = join(source, name);
      const info = await lstat(sourceFile);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 262144)
        throw new Error('Bridge source file is not a bounded regular file.');
      const bytes = await readFile(sourceFile);
      await writeFile(join(stage, name), bytes, { mode: 0o644, flag: 'wx' });
      files.push({ name, sha256: sha(bytes) });
    }
    await writeFile(
      join(stage, MARKER),
      JSON.stringify(
        { product: 'TRAX first-party companion', script: SCRIPT_NAME, version: 1, files },
        null,
        2,
      ) + '\n',
      { mode: 0o644, flag: 'wx' },
    );
    // Record intent before changing the target so interruption leaves a reviewable recovery path.
    const receipt: BridgeInstallReceipt = {
      version: 1,
      installedAt: new Date().toISOString(),
      targetDirectory: target,
      priorExisted,
      backupPath,
      manifestPath,
      files,
      activated: false,
    };
    await writeFile(
      manifestPath,
      JSON.stringify({ ...receipt, state: 'prepared' }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    if (priorExisted && backupPath) {
      await rename(target, backupPath);
      movedOld = true;
    }
    await rename(stage, target);
    installedNew = true;
    await writeFile(
      manifestPath,
      JSON.stringify({ ...receipt, state: 'installed' }, null, 2) + '\n',
      { mode: 0o600 },
    );
    return receipt;
  } catch (error) {
    if (!installedNew && movedOld && backupPath) await rename(backupPath, target);
    if (await exists(stage)) await rm(stage, { recursive: true });
    throw error;
  }
}

/** Explicit setup rollback. Rejects later source changes rather than deleting them. */
export async function rollbackBridgeInstall(receipt: BridgeInstallReceipt): Promise<void> {
  const target = receipt.targetDirectory;
  if (receipt.version !== 1 || target.split('/').at(-1) !== SCRIPT_NAME || !isAbsolute(target))
    throw new Error('Invalid install receipt.');
  await plainDirectory(target);
  const installedFiles = await verifyManagedFiles(target);
  if (!knownFiles(receipt.files)) throw new Error('Incomplete or unknown install receipt.');
  if (
    receipt.files.length !== installedFiles.length ||
    receipt.files.some(
      (file) =>
        !installedFiles.some(
          (installed) => installed.name === file.name && installed.sha256 === file.sha256,
        ),
    )
  )
    throw new Error('Installed script changed after this receipt; refusing rollback.');
  for (const file of receipt.files) {
    if (sha(await readFile(join(target, file.name))) !== file.sha256)
      throw new Error('Installed script changed after this receipt; refusing rollback.');
  }
  if (!receipt.priorExisted && receipt.backupPath !== null)
    throw new Error('Unexpected backup path for a new install.');
  if (receipt.priorExisted) {
    if (
      !receipt.backupPath ||
      !isAbsolute(receipt.backupPath) ||
      relative(dirname(receipt.manifestPath), receipt.backupPath).startsWith('..')
    )
      throw new Error('Backup path is invalid.');
    await plainDirectory(receipt.backupPath);
    await verifyManagedFiles(receipt.backupPath);
  }
  // Move the current folder aside first; only remove our verified version after restoring the prior one.
  const removal = `${target}-${randomUUID()}.rollback`;
  await rename(target, removal);
  try {
    if (receipt.backupPath) await rename(receipt.backupPath, target);
  } catch (error) {
    await rename(removal, target);
    throw error;
  }
  await rm(removal, { recursive: true });
  await writeFile(
    receipt.manifestPath,
    JSON.stringify(
      { ...receipt, state: 'rolled-back', rolledBackAt: new Date().toISOString() },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
}
