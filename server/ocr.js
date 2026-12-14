// Reads text from a receipt photo on our own server with Tesseract, so a screen
// capture can be checked through the fast receipt-link path instead of links.et's
// slow photo reader. Only identifiers are taken from the text; the payment itself
// is always fetched from CBE.
import { execFile } from 'node:child_process';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const WHITELIST = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-';

function run(file, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('tesseract', [file, 'stdout', '--psm', '11', '-c', `tessedit_char_whitelist=${WHITELIST}`], { timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, OMP_THREAD_LIMIT: '1' } }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** base64 JPEG/PNG -> recognised text. Throws if tesseract is missing or too slow. */
export async function ocrImage(base64, { timeoutMs = 20000 } = {}) {
  const file = join(tmpdir(), `ocr-${randomUUID()}.img`);
  await writeFile(file, Buffer.from(base64, 'base64'));
  try {
    return await run(file, timeoutMs);
  } finally {
    await unlink(file).catch(() => {});
  }
}
