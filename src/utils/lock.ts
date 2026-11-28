import {
  openSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  closeSync,
} from "node:fs";
export function managerLock(path: string) {
  const acquire = () => openSync(path, "wx", 0o600);
  let fd: number;
  try {
    fd = acquire();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const pid = Number(readFileSync(path, "utf8"));
    if (!Number.isInteger(pid) || pid < 1)
      throw new Error("Invalid lock; inspect before removing");
    try {
      process.kill(pid, 0);
      throw new Error("Another manager/maintenance operation is active");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
    unlinkSync(path);
    fd = acquire();
  }
  writeFileSync(fd, String(process.pid));
  return () => {
    closeSync(fd);
    unlinkSync(path);
  };
}
