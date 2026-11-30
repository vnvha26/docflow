import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FileVault } from '../crypto/file-vault.service';
import { ObjectNotFoundError, ObjectStorage } from './object-storage';

export async function readOriginal(
  storage: ObjectStorage, vault: FileVault, key: string, keyRef: string, context: { copyId: string; userId: string }, expectedBytes: number,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > expectedBytes) return callback(new Error('SOURCE_CORRUPT'));
      parts.push(chunk);
      callback();
    },
  });
  try {
    await pipeline(await storage.get(key), vault.openStream(keyRef, context), sink);
  } catch (error) {
    for (const part of parts) part.fill(0);
    if (error instanceof ObjectNotFoundError) throw new Error('SOURCE_MISSING');
    throw new Error('SOURCE_UNREADABLE');
  }
  const file = Buffer.concat(parts, total);
  for (const part of parts) part.fill(0);
  if (total !== expectedBytes) {
    file.fill(0);
    throw new Error('SOURCE_CORRUPT');
  }
  return file;
}
