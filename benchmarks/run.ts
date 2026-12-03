/**
 * Numiq benchmark suite.
 *
 * Run with `npm run bench`. Add `--json out.json` to save results for comparison, or
 * `--filter <text>` to run a subset.
 *
 * Every case measures a whole public operation rather than an internal helper, because
 * the question is how long a caller waits, not whether one loop is tight.
 */

import { writeFileSync } from "node:fs";
import { consume, formatMs, heapUsed, makeJoinInputs, makeSalesRows, seededRandom, time } from "./lib/harness.js";
import type { Sample } from "./lib/harness.js";
import { createDataset } from "../src/core/dataset.js";
import { parseDelimited } from "../src/io/parsers/csv.js";
import { chunkDelimited, reduceChunks } from "../src/io/chunk.js";
import { detectDelimiter, tokenizeRecords } from "../src/io/parsers/csv-tokenizer.js";
import { toCSV, toInterchange, toTableData } from "../src/io/interchange.js";
import { pipeline } from "../src/core/pipeline.js";

interface CaseResult {
  group: string;
  name: string;
  rows: number;
  timing: Sample;
}

const SIZES = [
  { label: "small", rows: 1_000 },
  { label: "medium", rows: 25_000 },
  { label: "large", rows: 100_000 },
] as const;

const filterArg = process.argv.indexOf("--filter");
const filter = filterArg === -1 ? null : (process.argv[filterArg + 1] ?? "");
const jsonArg = process.argv.indexOf("--json");
const jsonPath = jsonArg === -1 ? null : (process.argv[jsonArg + 1] ?? "benchmarks/results/latest.json");

const results: CaseResult[] = [];

function selected(group: string, name: string): boolean {
  if (filter === null) return true;
  return `${group} ${name}`.toLowerCase().includes(filter.toLowerCase());
}

async function bench(group: string, name: string, rows: number, run: () => unknown | Promise<unknown>): Promise<void> {
  if (!selected(group, name)) return;
  const timing = await time(run);
  results.push({ group, name, rows, timing });
  console.log(
    `  ${name.padEnd(38)} ${formatMs(timing.median).padStart(10)}  (min ${formatMs(timing.min)}, p95 ${formatMs(timing.p95)})`,
  );
}

/** A CSV document of the given row count, built once so parsing is what gets measured. */
function makeCsv(rows: number): string {
  const random = seededRandom(11);
  const lines = ["order_id,region,channel,units,revenue,cost,sold_at"];
  const base = Date.UTC(2024, 0, 1);
  const regions = ["north", "south", "east", "west"];
  const channels = ["web", "store", "partner", "phone"];
  for (let index = 0; index < rows; index += 1) {
    const region = regions[Math.floor(random() * 4)] as string;
    const channel = channels[Math.floor(random() * 4)] as string;
    const units = 1 + Math.floor(random() * 20);
    const revenue = (Math.round(random() * 100_000) / 100).toFixed(2);
    const cost = (Math.round(random() * 60_000) / 100).toFixed(2);
    const date = new Date(base + Math.floor(random() * 365) * 86_400_000).toISOString().slice(0, 10);
    lines.push(`${index + 1},${region},${channel},${units},${revenue},${cost},${date}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  console.log(`Numiq benchmarks  |  node ${process.version}  |  ${new Date().toISOString()}`);
  const baselineHeap = heapUsed();
  console.log(`baseline heap: ${(baselineHeap / 1024 / 1024).toFixed(1)}MB\n`);

  for (const size of SIZES) {
    const rows = makeSalesRows(size.rows);
    console.log(`${size.label} (${size.rows.toLocaleString()} rows)`);

    await bench("construct", "createDataset(rows)", size.rows, () => consume(createDataset(rows)));

    const dataset = createDataset(rows);
    await bench("access", "data getter (full copy)", size.rows, () => consume(dataset.data));
    await bench("access", "schema getter", size.rows, () => consume(dataset.schema));
    await bench("access", "info()", size.rows, () => consume(dataset.info()));

    await bench("transform", "filter (numeric)", size.rows, () =>
      consume(dataset.filter((row) => (row.revenue as number) > 500)),
    );
    await bench("transform", "sort (numeric column)", size.rows, () => consume(dataset.sort("revenue", "desc")));
    await bench("transform", "select (3 columns)", size.rows, () =>
      consume(dataset.select(["order_id", "region", "revenue"])),
    );
    await bench("transform", "groupBy + aggregate", size.rows, () =>
      consume(
        dataset.groupBy("region").aggregate({
          total: { column: "revenue", op: "sum" },
          orders: { op: "count" },
        }),
      ),
    );
    await bench("transform", "describe()", size.rows, () => consume(dataset.describe()));
    await bench("transform", "table()", size.rows, () => consume(dataset.table()));

    console.log("");
  }

  // Joins are measured separately: the dimension side stays fixed, so the number
  // reported is the cost of probing, not of building both inputs.
  const { fact, dimension } = makeJoinInputs(100_000);
  const factData = createDataset(fact);
  const dimensionData = createDataset(dimension);
  console.log("joins (100,000 fact rows x 200 dimension rows)");
  await bench("join", "inner join on rep_id", 100_000, () =>
    consume(factData.join(dimensionData, { on: "rep_id", how: "inner" })),
  );
  console.log("");

  // Parsing is measured on text, since that is what a caller hands over.
  console.log("parsing");
  for (const rows of [10_000, 50_000]) {
    const csv = makeCsv(rows);
    await bench("parse", `parseDelimited ${rows.toLocaleString()} rows`, rows, () =>
      consume(parseDelimited(csv, { format: "csv", delimiter: "," })),
    );
  }
  console.log("");

  // Chunked reading, to show what streaming buys and what it costs. The whole-file parse
  // above is the baseline: chunking should be within noise of it, because the win is peak
  // memory, not throughput.
  console.log("chunked parsing");
  for (const rows of [10_000, 50_000]) {
    const csv = makeCsv(rows);
    await bench("chunk", `chunkDelimited ${rows.toLocaleString()} rows (1,000/chunk)`, rows, () =>
      consume([...chunkDelimited(csv, "csv", { chunkSize: 1_000 })]),
    );
    await bench("chunk", `reduceChunks ${rows.toLocaleString()} rows (1,000/chunk)`, rows, () =>
      consume(reduceChunks(csv, "csv", (sum, chunk) => sum + chunk.rowCount, 0, { chunkSize: 1_000 })),
    );
  }

  // Chunk size should affect overhead, not correctness. A very small chunk makes the
  // per-chunk rebuild visible; a chunk larger than the file is the degenerate one-chunk case.
  const sweepCsv = makeCsv(50_000);
  for (const chunkSize of [100, 1_000, 10_000]) {
    await bench("chunk-size", `chunkDelimited 50,000 rows (${chunkSize.toLocaleString()}/chunk)`, 50_000, () =>
      consume([...chunkDelimited(sweepCsv, "csv", { chunkSize })]),
    );
  }
  console.log("");

  // Delimiter detection reads a sample, not the file. These cases exist to keep it that
  // way: if detection ever goes back to splitting the whole input, the large-input case
  // moves from microseconds to milliseconds and the ratio below collapses.
  console.log("delimiter detection");
  for (const rows of [10_000, 200_000]) {
    const csv = makeCsv(rows);
    await bench("detect", `detectDelimiter ${rows.toLocaleString()} rows`, rows, () => detectDelimiter(csv));
  }
  console.log("");

  // Incremental tokenization on its own, so the record walk can be measured without the
  // dataset construction that normally follows it.
  console.log("tokenization");
  for (const rows of [10_000, 50_000]) {
    const csv = makeCsv(rows);
    await bench("tokenize", `tokenizeRecords ${rows.toLocaleString()} rows`, rows, () => {
      let records = 0;
      for (const record of tokenizeRecords(csv, ",")) records += record.length;
      return records;
    });
  }
  console.log("");

  // Conversion, which sits on the boundary to a consumer such as Numviz.
  console.log("interchange");
  const exportData = createDataset(makeSalesRows(25_000));
  await bench("interchange", "toTableData 25,000 rows", 25_000, () => consume(toTableData(exportData)));
  await bench("interchange", "toInterchange 25,000 rows", 25_000, () => consume(toInterchange(exportData)));
  await bench("interchange", "toCSV 25,000 rows", 25_000, () => consume(toCSV(exportData)));

  // A large grouped aggregation, where the hash table and the per-group reducers both scale.
  const aggregateData = createDataset(makeSalesRows(100_000));
  await bench("aggregate", "groupBy 4 groups, 100,000 rows", 100_000, () =>
    consume(
      aggregateData.groupBy("region").aggregate({
        total: { column: "revenue", op: "sum" },
        mean: { column: "revenue", op: "mean" },
        orders: { op: "count" },
        reps: { column: "channel", op: "nunique" },
      }),
    ),
  );
  console.log("");

  // A pipeline chain, to catch per-step overhead that single operations hide.
  const chainData = createDataset(makeSalesRows(25_000));
  console.log("pipeline (25,000 rows)");
  await bench("pipeline", "load -> filter -> sort -> validate", 25_000, async () => {
    const built = pipeline()
      .load(() => chainData)
      .transform((data) => data.filter((row) => (row.revenue as number) > 500))
      .transform((data) => data.sort("revenue", "desc"))
      .validate({ revenue: { type: "number" } })
      .build();
    consume(await built.run());
  });
  console.log("");

  const peakHeap = heapUsed();
  console.log(
    `heap after run: ${(peakHeap / 1024 / 1024).toFixed(1)}MB (delta ${((peakHeap - baselineHeap) / 1024 / 1024).toFixed(1)}MB)`,
  );

  if (jsonPath !== null) {
    writeFileSync(
      jsonPath,
      `${JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, cases: results }, null, 2)}\n`,
    );
    console.log(`\nwrote ${jsonPath}`);
  }
}

await main();
