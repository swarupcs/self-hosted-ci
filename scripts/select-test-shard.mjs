import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [planPath, inventoryPath, number] = process.argv.slice(2);
const shard = Number(number);
if (!planPath || !inventoryPath || !Number.isInteger(shard))
  throw new Error(
    "Usage: node scripts/select-test-shard.mjs PLAN.json INVENTORY.json SHARD",
  );

const plan = JSON.parse(readFileSync(planPath, "utf8"));
const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
const count = plan.requestedShards;
if (
  !Number.isInteger(count) ||
  count < 2 ||
  count > 16 ||
  shard < 1 ||
  shard > count
)
  throw new Error("Shard is outside the range in the exported plan");

const timings = new Map(
  plan.shards.flatMap(({ tests }) =>
    tests.map(({ id, seconds }) => [id, seconds]),
  ),
);
const samples = [...timings.values()]
  .filter((seconds) => seconds > 0)
  .sort((a, b) => a - b);
const fallback = samples[Math.floor(samples.length / 2)] ?? 1;

const selectors = new Map();
const seen = new Set();
for (const { classname = "", name, selector } of inventory) {
  if (
    typeof classname !== "string" ||
    typeof name !== "string" ||
    !name ||
    typeof selector !== "string" ||
    !selector
  )
    throw new Error(
      "Every inventory entry needs a test name and runner selector",
    );
  const id = createHash("sha256")
    .update(JSON.stringify([classname, name]))
    .digest("hex");
  const caseKey = JSON.stringify([selector, id]);
  if (seen.has(caseKey)) continue;
  seen.add(caseKey);
  selectors.set(
    selector,
    (selectors.get(selector) ?? 0) + (timings.get(id) ?? fallback),
  );
}

const shards = Array.from({ length: count }, () => ({
  seconds: 0,
  selectors: [],
}));
for (const [selector, seconds] of [...selectors].sort(
  ([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0),
)) {
  const target = shards.reduce((a, b) =>
    b.seconds < a.seconds ||
    (b.seconds === a.seconds && b.selectors.length < a.selectors.length)
      ? b
      : a,
  );
  target.selectors.push(selector);
  target.seconds += seconds;
}
console.log(JSON.stringify(shards[shard - 1].selectors));
