import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  mkdtemp,
  mkdir,
  rm,
  realpath,
  writeFile,
  readFile,
  symlink,
  access,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installBridge,
  rollbackBridgeInstall,
  getBridgeSetupStatus,
  SCRIPT_NAME,
} from '../src/bridge/setup';
import type { BridgeInstallReceipt } from '../src/bridge/types';

describe('first-party script setup on temporary folders only', () => {
  let root: string;
  let library: string;
  let backup: string;
  let source: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'trax-setup-')));
    library = join(root, 'User Library');
    backup = join(root, 'backups');
    source = join(root, 'source');
    await mkdir(library);
    await mkdir(backup);
    await mkdir(source);
    for (const name of [
      '__init__.py',
      'protocol.py',
      'reader.py',
      'surface.py',
      'native_test.py',
      'native_passage.py',
    ])
      await writeFile(join(source, name), `# ${name}\ndef create_instance():\n    pass\n`);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const options = () => ({
    sourceDirectory: source,
    userLibraryPath: library,
    backupDirectory: backup,
  });
  const legacyInstall = async (): Promise<BridgeInstallReceipt> => {
    const current = await installBridge(options());
    const receipt = {
      ...current,
      files: current.files.filter(
        (file) => !['native_test.py', 'native_passage.py'].includes(file.name),
      ),
    };
    await rm(join(receipt.targetDirectory, 'native_test.py'));
    await rm(join(receipt.targetDirectory, 'native_passage.py'));
    const markerPath = join(receipt.targetDirectory, '.trax-install.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    await writeFile(markerPath, JSON.stringify({ ...marker, files: receipt.files }));
    await writeFile(receipt.manifestPath, JSON.stringify({ ...receipt, state: 'installed' }));
    return receipt;
  };
  it('installs only allowlisted first-party files without activation and rolls back', async () => {
    expect((await getBridgeSetupStatus(library)).installed).toBe(false);
    const receipt = await installBridge(options());
    expect(receipt.activated).toBe(false);
    expect(receipt.priorExisted).toBe(false);
    expect(receipt.files).toHaveLength(6);
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    expect(JSON.parse(await readFile(receipt.manifestPath, 'utf8')).state).toBe('installed');
    await rollbackBridgeInstall(receipt);
    expect((await getBridgeSetupStatus(library)).installed).toBe(false);
    expect(JSON.parse(await readFile(receipt.manifestPath, 'utf8')).state).toBe('rolled-back');
  });
  it('migrates an exact legacy four-file install and rolls back both recorded generations', async () => {
    const first = await legacyInstall();
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    const second = await installBridge(options());
    expect(second.files).toHaveLength(6);
    await access(join(second.targetDirectory, 'native_test.py'));
    expect(
      JSON.parse(await readFile(join(second.backupPath!, '.trax-install.json'), 'utf8')).files,
    ).toHaveLength(4);
    await expect(rollbackBridgeInstall(first)).rejects.toThrow('changed after this receipt');
    await rollbackBridgeInstall(second);
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    expect(await readdir(first.targetDirectory)).not.toContain('native_test.py');
    await rollbackBridgeInstall(first);
    expect((await getBridgeSetupStatus(library)).installed).toBe(false);
  });
  it('migrates the exact five-file native proof install and restores it on rollback', async () => {
    const prior = await installBridge(options());
    const files = prior.files.filter((file) => file.name !== 'native_passage.py');
    await rm(join(prior.targetDirectory, 'native_passage.py'));
    const markerPath = join(prior.targetDirectory, '.trax-install.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    await writeFile(markerPath, JSON.stringify({ ...marker, files }));
    const current = await installBridge(options());
    expect(current.files).toHaveLength(6);
    await rollbackBridgeInstall(current);
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    expect(await readdir(prior.targetDirectory)).not.toContain('native_passage.py');
    await access(join(prior.targetDirectory, 'native_test.py'));
  });
  it('preserves a legacy backup changed after migration', async () => {
    await legacyInstall();
    const current = await installBridge(options());
    const path = join(current.backupPath!, 'reader.py');
    await writeFile(path, '# human backup edit');
    await expect(rollbackBridgeInstall(current)).rejects.toThrow('changed');
    expect(await readFile(path, 'utf8')).toBe('# human backup edit');
    await access(join(current.targetDirectory, 'native_test.py'));
  });
  it('refuses a fifth source file not recorded by a legacy manifest', async () => {
    const first = await legacyInstall();
    const path = join(first.targetDirectory, 'native_test.py');
    await writeFile(path, '# unrecorded user file');
    await expect(installBridge(options())).rejects.toThrow('unknown files');
    await expect(rollbackBridgeInstall(first)).rejects.toThrow('unknown files');
    expect(await readFile(path, 'utf8')).toBe('# unrecorded user file');
  });
  it.each(['duplicate', 'unknown', 'partial'] as const)(
    'refuses a %s manifest file set',
    async (kind) => {
      const receipt = await installBridge(options());
      const markerPath = join(receipt.targetDirectory, '.trax-install.json');
      const marker = JSON.parse(await readFile(markerPath, 'utf8'));
      if (kind === 'duplicate') marker.files[4] = marker.files[0];
      if (kind === 'unknown') marker.files[4].name = 'unknown.py';
      if (kind === 'partial') marker.files = marker.files.slice(0, 3);
      await writeFile(markerPath, JSON.stringify(marker));
      expect((await getBridgeSetupStatus(library)).markerValid).toBe(false);
      await expect(installBridge(options())).rejects.toThrow('unmanaged');
      await expect(rollbackBridgeInstall(receipt)).rejects.toThrow('unmanaged');
      await access(join(receipt.targetDirectory, 'native_test.py'));
    },
  );
  it('permits current native module bytecode but rejects it for legacy installs', async () => {
    const legacy = await legacyInstall();
    const cache = join(legacy.targetDirectory, '__pycache__');
    await mkdir(cache);
    await writeFile(join(cache, 'native_test.cpython-311.pyc'), 'bytecode');
    await expect(installBridge(options())).rejects.toThrow('Unexpected bytecode');
    await rm(cache, { recursive: true });
    const current = await installBridge(options());
    await mkdir(join(current.targetDirectory, '__pycache__'));
    await writeFile(
      join(current.targetDirectory, '__pycache__', 'native_test.cpython-311.pyc'),
      'bytecode',
    );
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    await rollbackBridgeInstall(current);
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
  });
  it('rejects duplicate receipt entries even when every supplied hash matches', async () => {
    const receipt = await installBridge(options());
    const duplicate = { ...receipt, files: [...receipt.files.slice(0, 4), receipt.files[0]!] };
    await expect(rollbackBridgeInstall(duplicate)).rejects.toThrow('unknown install receipt');
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
  });
  it('backs up an existing verified first-party version and restores it', async () => {
    const first = await installBridge(options());
    const second = await installBridge(options());
    expect(second.priorExisted).toBe(true);
    expect(second.backupPath).not.toBeNull();
    await access(join(second.backupPath!, '__init__.py'));
    await rollbackBridgeInstall(second);
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(true);
    expect(await readFile(join(first.targetDirectory, '__init__.py'), 'utf8')).toContain(
      'create_instance',
    );
  });
  it('preserves other control surfaces and refuses an unmanaged same-name folder', async () => {
    const remote = join(library, 'Remote Scripts');
    await mkdir(remote);
    await mkdir(join(remote, 'OtherController'));
    await writeFile(join(remote, 'OtherController', 'keep.txt'), 'human');
    await mkdir(join(remote, SCRIPT_NAME));
    await expect(installBridge(options())).rejects.toThrow('unmanaged');
    expect(await readFile(join(remote, 'OtherController', 'keep.txt'), 'utf8')).toBe('human');
  });
  it('refuses update and rollback when a producer changed the installed script', async () => {
    const receipt = await installBridge(options());
    await writeFile(join(receipt.targetDirectory, 'reader.py'), '# human change');
    expect((await getBridgeSetupStatus(library)).markerValid).toBe(false);
    await expect(installBridge(options())).rejects.toThrow('changed');
    await expect(rollbackBridgeInstall(receipt)).rejects.toThrow('changed');
    expect(await readFile(join(receipt.targetDirectory, 'reader.py'), 'utf8')).toBe(
      '# human change',
    );
  });
  it('refuses symlink destinations', async () => {
    await symlink(backup, join(library, 'Remote Scripts'));
    await expect(installBridge(options())).rejects.toThrow('symbolic-link');
  });
});
