import crypto = require('crypto');
import fs = require('fs');
import path = require('path');

/** The bundled helper, by its full path, or why it is not used. */
export type HelperCheck = { exe: string; reason?: undefined } | { exe?: undefined; reason: string };

const EXE = 'gpumon.exe';

/**
 * The bundled helper for this CPU, bin/<rid>/gpumon.exe, if it may be run:
 *  - this build pins a SHA-256 for that rid (HELPER_SHA256, compiled into the extension),
 *  - the folder holds gpumon.exe as a plain file and nothing else, since Windows looks for
 *    the libraries a program imports in the program's own folder first,
 *  - the file's SHA-256 is the pinned one.
 *
 * Called right before every start of the helper; no result is kept. It catches a file
 * that is damaged, replaced or not the one this build was released with. It is not a
 * defence against a program already running as the same user, which can change the
 * extension itself, including the pinned hash.
 */
export async function bundledHelper(bin: string, rid: string, pinned: Readonly<Record<string, string>>): Promise<HelperCheck> {
  const want = Object.prototype.hasOwnProperty.call(pinned, rid) ? pinned[rid] : undefined;
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/.test(want)) {
    return { reason: `this package has no bundled helper for ${rid}` };
  }
  const where = `bin/${rid}`;
  const dir = path.join(bin, rid);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  }
  catch (e: any) {
    return { reason: `${where} cannot be read (${e?.code ?? e?.message ?? e})` };
  }
  const others = entries.filter(e => e.name !== EXE).map(e => e.name);
  if (others.length) {
    return { reason: `${where} holds other files besides ${EXE}: ${others.slice(0, 5).join(', ')}${others.length > 5 ? ', ...' : ''}` };
  }
  if (!entries.length) {
    return { reason: `${where}/${EXE} is missing` };
  }
  if (!entries[0].isFile()) {
    return { reason: `${where}/${EXE} is not a plain file` };
  }
  const exe = path.join(dir, EXE);
  let got: string;
  try {
    got = crypto.createHash('sha256').update(await fs.promises.readFile(exe)).digest('hex');
  }
  catch (e: any) {
    return { reason: `${where}/${EXE} cannot be read (${e?.code ?? e?.message ?? e})` };
  }
  if (got !== want) {
    return { reason: `${where}/${EXE} does not match the SHA-256 recorded in this package` };
  }
  return { exe };
}
