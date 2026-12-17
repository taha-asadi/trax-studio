import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { AuthorizedNativeCopy, NativeGrant } from './types';

export const defaultNativeGrantDirectory = () =>
  join(homedir(), '.trax', 'bridge-v1', 'native-passage-grants');

export async function verifyNativeCopy(copy: AuthorizedNativeCopy): Promise<void> {
  if (
    !/^[a-f0-9]{64}$/.test(copy.baselineSha256) ||
    extname(copy.savedPath).toLowerCase() !== '.als' ||
    (await realpath(copy.savedPath)) !== copy.savedPath
  )
    throw new Error(
      'The verified copy must be a canonical saved Live set with a recorded baseline.',
    );
  const handle = await open(copy.savedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (
      !before.isFile() ||
      before.size === 0 ||
      before.size > 64 * 1024 * 1024 ||
      (process.getuid && before.uid !== process.getuid())
    )
      throw new Error('The verified copy is not a bounded owned regular file.');
    const digest = createHash('sha256')
      .update(await handle.readFile())
      .digest('hex');
    const after = await handle.stat();
    if (
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      digest !== copy.baselineSha256
    )
      throw new Error('The verified copy no longer matches its recorded baseline.');
  } finally {
    await handle.close();
  }
}

export async function writeNativeGrant(
  grant: NativeGrant,
  directory = defaultNativeGrantDirectory(),
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(grant.grantId))
    throw new Error('Invalid native scope identity.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== resolve(directory))
    throw new Error('Native grant directory must be canonical.');
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error('Native grant directory must be private.');
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const destination = join(directory, `${grant.grantId}.json`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(JSON.stringify(grant));
    await handle.sync();
    await handle.close();
    await rename(temporary, destination);
    const parent = await open(dirname(destination), constants.O_RDONLY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
  }
}
