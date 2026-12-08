import { lstat, mkdir, open, rename, rm, chmod } from "node:fs/promises";
import { join } from "node:path";
import { ExportError } from "./api";

export async function directory(parent: string, name: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new ExportError("Unsafe directory name");
  const path = join(parent, name);
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  if (!(await lstat(path)).isDirectory()) throw new ExportError("Unsafe export directory");
  await chmod(path, 0o700);
  return path;
}
export async function regular(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new ExportError("Unsafe export file");
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
export async function atomic(path: string, data: AsyncIterable<string | Uint8Array> | Iterable<string> | string) {
  const tmp = path + ".partial";
  if (await regular(tmp)) await rm(tmp);
  const file = await open(tmp, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
    await file.close();
    await rename(tmp, path);
  } finally { await file.close(); await rm(tmp, { force: true }); }
}
export const json = (path: string, value: unknown) => atomic(path, JSON.stringify(value, null, 2) + "\n");
