import { readFileSync, writeFileSync } from "node:fs";
import { projectPta, type PtaSeed } from "./project";

const [input, output] = process.argv.slice(2);
try {
  if (!input || !output)
    throw new Error("Expected private input and output paths");
  const { snapshot, seed, publishedAt } = JSON.parse(
    readFileSync(input, "utf8"),
  ) as {
    snapshot: unknown;
    seed: PtaSeed;
    publishedAt: string;
  };
  const rows = await projectPta(snapshot, seed, publishedAt);
  writeFileSync(output, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ materialized: rows.length }));
} catch {
  console.error("PTA normalization failed. Financial input withheld.");
  process.exitCode = 1;
}
