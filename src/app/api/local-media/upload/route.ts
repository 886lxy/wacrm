import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';

export const runtime = 'nodejs';

const MEDIA_ROOT = path.join(process.cwd(), 'data', 'media');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOCAL_MEDIA_BYTES = 500 * 1024 * 1024;

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'file.bin');
  const hasExt = /\.[^.]+$/.test(base);
  const ext = hasExt ? base.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() : 'bin';
  const stem = base
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 60) || 'file';
  return `${Date.now()}-${stem}.${ext || 'bin'}`;
}

export async function POST(request: Request) {
  let accountId: string;
  try {
    const ctx = await getCurrentAccount();
    accountId = ctx.accountId;
  } catch (err) {
    return toErrorResponse(err);
  }

  if (!UUID_RE.test(accountId)) {
    return NextResponse.json({ error: 'Invalid account' }, { status: 400 });
  }

  const contentLength = Number(request.headers.get('content-length') || '0');
  if (contentLength > MAX_LOCAL_MEDIA_BYTES) {
    return NextResponse.json(
      { error: `File exceeds the ${MAX_LOCAL_MEDIA_BYTES / (1024 * 1024)} MB local limit` },
      { status: 413 },
    );
  }

  if (!request.body) {
    return NextResponse.json({ error: 'Missing file body' }, { status: 400 });
  }

  const rawHeader = request.headers.get('x-filename') || 'file.bin';
  let decodedName = 'file.bin';
  try {
    decodedName = decodeURIComponent(rawHeader);
  } catch {
    decodedName = rawHeader;
  }
  const safeName = sanitizeFilename(decodedName);

  const targetDir = path.resolve(MEDIA_ROOT, `account-${accountId}`);
  const finalPath = path.resolve(targetDir, safeName);
  const rootWithSep = path.resolve(MEDIA_ROOT) + path.sep;
  if (!finalPath.startsWith(rootWithSep) || !finalPath.startsWith(targetDir + path.sep)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  await fsp.mkdir(targetDir, { recursive: true });
  const tempPath = `${finalPath}.tmp`;
  const readStream = Readable.fromWeb(request.body as unknown as import('node:stream/web').ReadableStream);
  const writeStream = fs.createWriteStream(tempPath);

  let totalBytes = 0;
  let tooLarge = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (err: unknown) => {
        readStream.destroy();
        writeStream.destroy();
        reject(err);
      };
      readStream.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_LOCAL_MEDIA_BYTES) {
          tooLarge = true;
          fail(new Error('PAYLOAD_TOO_LARGE'));
          return;
        }
        if (!writeStream.write(chunk)) {
          readStream.pause();
          writeStream.once('drain', () => readStream.resume());
        }
      });
      readStream.once('error', fail);
      writeStream.once('error', fail);
      readStream.once('end', () => writeStream.end());
      writeStream.once('finish', () => resolve());
    });

    if (totalBytes === 0) {
      await fsp.rm(tempPath, { force: true });
      return NextResponse.json({ error: 'Empty file' }, { status: 400 });
    }

    await fsp.rename(tempPath, finalPath);
    const mediaUrl = `/api/local-media/${accountId}/${safeName}`;
    return NextResponse.json({ mediaUrl, path: `local:${mediaUrl}` }, { status: 201 });
  } catch (err) {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    if (tooLarge) {
      return NextResponse.json(
        { error: `File exceeds the ${MAX_LOCAL_MEDIA_BYTES / (1024 * 1024)} MB local limit` },
        { status: 413 },
      );
    }
    console.error('[local-media/upload] failed:', err);
    return NextResponse.json({ error: 'Failed to store local media' }, { status: 500 });
  }
}
