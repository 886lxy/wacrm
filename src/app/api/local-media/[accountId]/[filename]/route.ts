import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { requireApiKey } from '@/lib/auth/api-context';
import { toApiErrorResponse } from '@/lib/api/v1/respond';

export const runtime = 'nodejs';

const MEDIA_ROOT = path.join(process.cwd(), 'data', 'media');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_FILE_RE = /^[a-zA-Z0-9._-]+$/;

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'application/pdf',
  'text/plain; charset=utf-8',
]);

async function resolveCallerAccountId(
  request: Request,
): Promise<{ accountId: string } | { response: NextResponse }> {
  if (request.headers.get('authorization')) {
    try {
      const ctx = await requireApiKey(request, 'messages:read');
      return { accountId: ctx.accountId };
    } catch (err) {
      return { response: toApiErrorResponse(err) };
    }
  }
  try {
    const ctx = await getCurrentAccount();
    return { accountId: ctx.accountId };
  } catch (err) {
    return { response: toErrorResponse(err) };
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ accountId: string; filename: string }> },
) {
  const { accountId, filename } = await params;

  const caller = await resolveCallerAccountId(request);
  if ('response' in caller) return caller.response;

  const cleanAccountId = accountId.replace(/^account-/, '');
  if (!UUID_RE.test(cleanAccountId) || caller.accountId !== cleanAccountId) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const baseName = path.basename(filename);
  if (!baseName || baseName !== filename || !SAFE_FILE_RE.test(baseName)) {
    return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
  }

  const targetDir = path.resolve(MEDIA_ROOT, `account-${cleanAccountId}`);
  const fullPath = path.resolve(targetDir, baseName);
  const rootWithSep = path.resolve(MEDIA_ROOT) + path.sep;
  if (!fullPath.startsWith(rootWithSep) || !fullPath.startsWith(targetDir + path.sep)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    const stat = await fsp.stat(fullPath);
    const total = stat.size;
    const ext = path.extname(baseName).toLowerCase();
    const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
    const disposition = INLINE_TYPES.has(contentType)
      ? 'inline'
      : `attachment; filename="${baseName}"`;

    const rangeHeader = request.headers.get('range');
    if (rangeHeader && total > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        if (start <= end && start < total) {
          const nodeStream = fs.createReadStream(fullPath, { start, end });
          const webStream = Readable.toWeb(nodeStream) as ReadableStream;
          return new NextResponse(webStream, {
            status: 206,
            headers: {
              'Content-Type': contentType,
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(end - start + 1),
              'Cache-Control': 'private, max-age=86400',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      }
    }

    const nodeStream = fs.createReadStream(fullPath);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;
    return new NextResponse(webStream, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(total),
        'Content-Disposition': disposition,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({ error: 'Failed to read media' }, { status: 500 });
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ accountId: string; filename: string }> },
) {
  const { accountId, filename } = await params;

  const caller = await resolveCallerAccountId(request);
  if ('response' in caller) return caller.response;

  const cleanAccountId = accountId.replace(/^account-/, '');
  if (!UUID_RE.test(cleanAccountId) || caller.accountId !== cleanAccountId) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const baseName = path.basename(filename);
  if (!baseName || baseName !== filename || !SAFE_FILE_RE.test(baseName)) {
    return NextResponse.json({ error: 'Invalid filename' }, { status: 400 });
  }

  const targetDir = path.resolve(MEDIA_ROOT, `account-${cleanAccountId}`);
  const fullPath = path.resolve(targetDir, baseName);
  const rootWithSep = path.resolve(MEDIA_ROOT) + path.sep;
  if (!fullPath.startsWith(rootWithSep) || !fullPath.startsWith(targetDir + path.sep)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  try {
    await fsp.rm(fullPath, { force: true });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: 'Failed to delete media' }, { status: 500 });
  }
}
