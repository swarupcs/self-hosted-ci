// Drizzle Kit qualifies foreign-key targets with "public". Migrations must stay
// schema-relative (tests run them in isolated schemas; deployments may use another schema),
// so generated files are rewritten before review. Files without the qualifier are untouched,
// so checksums of applied migrations never change.
import { readdir, readFile, writeFile } from "node:fs/promises";

const directory = new URL("../drizzle/", import.meta.url);
for (const file of (await readdir(directory)).filter((f) =>
  f.endsWith(".sql"),
)) {
  const path = new URL(file, directory);
  const sql = await readFile(path, "utf8");
  const relative = sql.replaceAll(`"public".`, "");
  if (relative !== sql) {
    await writeFile(path, relative);
    console.log(`Made ${file} schema-relative; review it before committing.`);
  }
}
