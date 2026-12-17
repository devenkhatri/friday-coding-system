import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { raw, type Request, type RequestHandler, type Response } from 'express';
import * as attachments from '../services/attachments.js';
import { HttpError } from '../util.js';

// Audio and video are too big to hold in memory, so an upload's body streams to
// a temp file under attachments.TMP_DIR while it is hashed. The caller hands the
// result to attachments.saveFile (directly, or through docs.createFromFile),
// which owns the file from then on. Whatever goes wrong here - the cap, a
// dropped connection - the temp file is deleted and the error is thrown.

export function contentTypeOf(req: Request): string {
  return String(req.header('content-type') ?? '')
    .split(';')[0]
    .trim();
}

export async function streamBodyToTemp(
  req: Request,
  res: Response,
  cap: number,
  capMessage: string,
): Promise<{ file: string; sha256: string }> {
  if (Number(req.header('content-length') ?? 0) > cap) {
    res.setHeader('Connection', 'close');
    throw new HttpError(413, capMessage);
  }
  fs.mkdirSync(attachments.TMP_DIR, { recursive: true });
  const file = path.join(attachments.TMP_DIR, crypto.randomBytes(16).toString('hex'));
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    await pipeline(
      req,
      new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > cap) return cb(new HttpError(413, capMessage));
          hash.update(chunk);
          cb(null, chunk);
        },
      }),
      fs.createWriteStream(file),
    );
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  return { file, sha256: hash.digest('hex') };
}

// The in-memory raw parser, with its refusal spoken plainly. body-parser throws
// a generic "request entity too large" that the app's error handler turns into
// a 400; a person needs to be told the limit, so it becomes a 413 carrying
// `message` instead.
export function rawBody(limit: number | string, message: string): RequestHandler {
  const parse = raw({ type: () => true, limit });
  return (req, res, next) =>
    parse(req, res, err => {
      const tooLarge =
        typeof err === 'object' && err !== null && (err as { type?: unknown }).type === 'entity.too.large';
      next(tooLarge ? new HttpError(413, message) : err);
    });
}
