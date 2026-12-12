// node --test scripts/pricing
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  planUpdate, perTokenToPer1k, serialize, validateUpstream, checkFreshness,
  renderReport, daysBetween, addDays, main, DEFAULT_FILE, DEFAULT_CATALOG, syncCatalogPrices,
} from "./update-pricing.mjs";

const TODAY = "2026-12-11";
const baseDoc = () => ({
  schema_version: 1,
  unit: "usd_per_1k_output_tokens",
  last_verified: "2026-12-01",
  max_age_days: 90,
  models: {
    "anthropic/sonnet": { output_per_1k: 0.01, input_per_1k: 0.002, status: "active", litellm_key: "claude-sonnet" },
    "openai/gpt": { output_per_1k: 0.01, input_per_1k: 0.0025, status: "active", litellm_key: "gpt" },
    "old/model": { output_per_1k: 0.0004, status: "discontinued" },
    "openrouter/auto": { output_per_1k: 0.003, status: "estimate" },
    "local:7b": { output_per_1k: 0, status: "free" },
  },
});
const baseUp = () => ({
  "claude-sonnet": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 },
  gpt: { input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5 },
});

test("per-token to per-1K has no float noise", () => {
  assert.equal(perTokenToPer1k(1e-5), 0.01);
  assert.equal(perTokenToPer1k(1.5e-7), 0.00015);
  assert.equal(perTokenToPer1k(2.5e-5), 0.025);
  assert.equal(perTokenToPer1k(6e-7), 0.0006);
});

test("no change: file untouched, last_verified not re-stamped inside the bump window", () => {
  const { doc, report } = planUpdate(baseDoc(), baseUp(), { today: TODAY });
  assert.deepEqual(doc, baseDoc());
  assert.equal(report.verifiedAll, true);
  assert.equal(report.bumped, false);
});

test("no change but older than the bump window: last_verified is re-stamped", () => {
  const d = baseDoc(); d.last_verified = "2026-10-01";
  const { doc, report } = planUpdate(d, baseUp(), { today: TODAY });
  assert.equal(doc.last_verified, TODAY);
  assert.equal(report.bumped, true);
});

test("a changed rate is applied (output and input) and bumps last_verified", () => {
  const up = baseUp();
  up["claude-sonnet"] = { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 };
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(doc.models["anthropic/sonnet"].output_per_1k, 0.015);
  assert.equal(doc.models["anthropic/sonnet"].input_per_1k, 0.003);
  assert.equal(doc.last_verified, TODAY);
  assert.deepEqual(report.changes.map((c) => c.field).sort(), ["input_per_1k", "output_per_1k"]);
});

test("a change of more than 10x is refused, the old value kept, and last_verified NOT bumped", () => {
  const up = baseUp();
  up["claude-sonnet"].output_cost_per_token = 1e-3; // 100x
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(doc.models["anthropic/sonnet"].output_per_1k, 0.01);
  assert.equal(report.anomalies.length, 1);
  assert.equal(report.needsAttention, true);
  assert.equal(doc.last_verified, "2026-12-01");
});

test("a 10x drop is refused too (a unit slip in either direction)", () => {
  const up = baseUp();
  up["claude-sonnet"].output_cost_per_token = 1e-7;
  const { report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(report.anomalies.length, 1);
});

test("zero, negative, missing and non-numeric upstream prices are anomalies, never written", () => {
  for (const bad of [0, -1e-5, null, undefined, "1e-5", NaN]) {
    const up = baseUp();
    up["claude-sonnet"].output_cost_per_token = bad;
    const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
    assert.equal(doc.models["anthropic/sonnet"].output_per_1k, 0.01, `kept for ${String(bad)}`);
    assert.equal(report.anomalies.length, 1, `anomaly for ${String(bad)}`);
  }
});

test("a model missing upstream keeps its price, is reported, and blocks the bump", () => {
  const up = baseUp(); delete up.gpt;
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(doc.models["openai/gpt"].output_per_1k, 0.01);
  assert.equal(report.missing.length, 1);
  assert.equal(doc.last_verified, "2026-12-01");
});

test("an active model with no litellm_key is reported, not silently skipped", () => {
  const d = baseDoc(); delete d.models["openai/gpt"].litellm_key;
  const { report } = planUpdate(d, baseUp(), { today: TODAY });
  assert.equal(report.missing.length, 1);
});

test("lookup is by exact key only: a reseller entry that merely ends the same way is ignored", () => {
  const up = baseUp(); delete up["claude-sonnet"];
  up["kyma/claude-sonnet"] = { output_cost_per_token: 2.7e-5 };
  const { report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(report.missing.length, 1);
});

test("inherited object keys are not treated as upstream entries", () => {
  const d = baseDoc(); d.models["openai/gpt"].litellm_key = "constructor";
  const { report } = planUpdate(d, baseUp(), { today: TODAY });
  assert.equal(report.missing.length, 1);
});

test("discontinued / estimate / free models are never touched or required upstream", () => {
  const up = baseUp();
  up["openrouter/auto"] = { output_cost_per_token: 9e-5 };
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(doc.models["openrouter/auto"].output_per_1k, 0.003);
  assert.equal(doc.models["old/model"].output_per_1k, 0.0004);
  assert.equal(report.skipped.length, 3);
  assert.equal(report.verifiedAll, true);
});

test("deprecation and long-context notes are warnings only", () => {
  const up = baseUp();
  up.gpt.deprecation_date = "2027-06-01"; // outside the 45-day window: no warning
  up["claude-sonnet"].deprecation_date = "2026-12-20";
  up["claude-sonnet"].output_cost_per_token_above_272k_tokens = 1.5e-5;
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(report.warnings.length, 2); // sonnet: near deprecation + long-context tier
  assert.equal(doc.models["anthropic/sonnet"].status, "active");
});

test("a deprecation date inside the window warns", () => {
  const up = baseUp(); up.gpt.deprecation_date = "2027-01-14";
  const { report } = planUpdate(baseDoc(), up, { today: TODAY });
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0].reason, /2027-01-14/);
});

test("planUpdate does not mutate its inputs", () => {
  const d = baseDoc(), up = baseUp();
  up["claude-sonnet"].output_cost_per_token = 2e-5;
  const dCopy = structuredClone(d), upCopy = structuredClone(up);
  planUpdate(d, up, { today: TODAY });
  assert.deepEqual(d, dCopy); assert.deepEqual(up, upCopy);
});

test("serialize keeps CRLF when the original used it, and LF otherwise", () => {
  assert.ok(serialize(baseDoc(), "{\r\n}\r\n").includes("\r\n"));
  assert.ok(!serialize(baseDoc(), "{\n}\n").includes("\r"));
});

test("validateUpstream rejects a truncated or wrong file", () => {
  assert.throws(() => validateUpstream({}), /only 0 entries/);
  assert.throws(() => validateUpstream([]), /not a JSON object/);
  assert.throws(() => validateUpstream(null), /not a JSON object/);
  validateUpstream(Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`m${i}`, {}])));
});

test("freshness and date helpers", () => {
  assert.equal(daysBetween("2026-09-01", "2026-12-11"), 101);
  assert.equal(addDays("2026-12-11", 45), "2027-01-25");
  const f = checkFreshness({ last_verified: "2026-09-01", max_age_days: 90 }, "2026-12-11");
  assert.deepEqual([f.age, f.stale], [101, true]);
  assert.equal(checkFreshness({ last_verified: "2026-12-11", max_age_days: 90 }, "2026-12-11").stale, false);
});

test("report names every refused or missing model and says the date was not bumped", () => {
  const up = baseUp(); delete up.gpt; up["claude-sonnet"].output_cost_per_token = 1e-3;
  const { doc, report } = planUpdate(baseDoc(), up, { today: TODAY });
  const md = renderReport(report, doc, { today: TODAY, sourceUrl: "x" });
  assert.match(md, /NOT bumped/);
  assert.match(md, /anthropic\/sonnet/);
  assert.match(md, /openai\/gpt/);
});

test("the real pricing.json is canonical (no formatting noise on the first automated run)", () => {
  const raw = readFileSync(DEFAULT_FILE, "utf8");
  assert.equal(serialize(JSON.parse(raw), raw), raw);
});

test("the real pricing.json: every active model has a litellm_key and a valid shape", () => {
  const doc = JSON.parse(readFileSync(DEFAULT_FILE, "utf8"));
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.unit, "usd_per_1k_output_tokens");
  for (const [name, e] of Object.entries(doc.models)) {
    assert.ok(Number.isFinite(e.output_per_1k) && e.output_per_1k >= 0, `${name} output_per_1k`);
    assert.ok(["active", "free", "subscription", "estimate", "discontinued"].includes(e.status), `${name} status`);
    if (e.status === "active") {
      assert.ok(e.litellm_key, `${name} needs a litellm_key`);
      assert.ok(e.output_per_1k > 0, `${name} active but priced at 0`);
    }
  }
});

test("main(): end to end against a fixture, --dry-run writes nothing, a real run writes and exits 0", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pricing-"));
  const file = path.join(dir, "pricing.json"), src = path.join(dir, "up.json"), rep = path.join(dir, "r.md");
  const orig = serialize(baseDoc(), "{\r\n}");
  writeFileSync(file, orig);
  const up = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`filler${i}`, {}]));
  Object.assign(up, baseUp()); up["claude-sonnet"].output_cost_per_token = 1.5e-5;
  writeFileSync(src, JSON.stringify(up));
  const log = console.log; console.log = () => {};
  try {
    assert.equal(await main(["--file", file, "--no-catalog", "--no-watch", "--source-file", src, "--today", TODAY, "--dry-run"]), 0);
    assert.equal(readFileSync(file, "utf8"), orig);
    assert.equal(await main(["--file", file, "--no-catalog", "--no-watch", "--source-file", src, "--today", TODAY, "--report", rep]), 0);
  } finally { console.log = log; }
  const written = readFileSync(file, "utf8");
  assert.ok(written.includes("\r\n"), "CRLF preserved");
  assert.equal(JSON.parse(written).models["anthropic/sonnet"].output_per_1k, 0.015);
  assert.match(readFileSync(rep, "utf8"), /0\.015/);
});

test("main() exits 3 when something needs a human, and --check reports staleness", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pricing-"));
  const file = path.join(dir, "pricing.json"), src = path.join(dir, "up.json");
  writeFileSync(file, serialize(baseDoc()));
  const up = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`filler${i}`, {}]));
  writeFileSync(src, JSON.stringify(up)); // none of our models upstream
  const lines = []; const log = console.log; console.log = (s) => lines.push(String(s));
  try {
    assert.equal(await main(["--file", file, "--no-catalog", "--no-watch", "--source-file", src, "--today", TODAY]), 3);
    lines.length = 0;
    assert.equal(await main(["--check", "--file", file, "--today", "2027-06-01"]), 0);
  } finally { console.log = log; }
  assert.match(lines.join("\n"), /stale=1/);
});

test("every model the desktop model picker offers has a price (an unpriced model is metered at $0 and the budget cap never fires)", () => {
  const src = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../apps/desktop/renderer/src/modelSelector.js"),
    "utf8",
  );
  const block = (name) => {
    const m = src.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`));
    assert.ok(m, `could not find ${name} in modelSelector.js; update this test if it was renamed`);
    return m[1];
  };
  const seedIds = [...block("CLOUD_API_KEY_SEED").matchAll(/id:\s*'([^']+)'/g)].map((x) => x[1]);
  const fallbackIds = [...block("CHEAP_CLOUD_FALLBACKS").matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(seedIds.length >= 4 && fallbackIds.length >= 3, "found too few model ids; the extraction is broken, not the prices");
  const priced = JSON.parse(readFileSync(DEFAULT_FILE, "utf8")).models;
  const unpriced = [...new Set([...seedIds, ...fallbackIds])].filter((id) => !(id in priced));
  assert.deepEqual(unpriced, [], `add these to packages/ai-backend/data/pricing.json: ${unpriced.join(", ")}`);
});

const catalogText = (eol = "\n") => [
  "{",
  '  "schema_version": 1,',
  '  "models": [',
  '    {', '      "id": "anthropic/sonnet",', '      "price_per_1k_input": 0.003,', '      "price_per_1k_output": 0.015,', '      "flags": ["new", "paid-addon"]', '    },',
  '    {', '      "id": "openai/gpt",', '      "price_per_1k_input": 0.0025,', '      "price_per_1k_output": 0.01', '    },',
  '    {', '      "id": "openrouter/auto",', '      "flags": []', '    },',
  '    {', '      "id": "local:7b",', '      "price_per_1k_output": 0.5', '    }',
  "  ]", "}", "",
].join(eol);

test("syncCatalogPrices rewrites only the drifting numbers and leaves the rest of the file alone", () => {
  const before = catalogText();
  const { text, changes } = syncCatalogPrices(before, baseDoc());
  assert.deepEqual(changes.map((c) => `${c.name}:${c.field}`), ["anthropic/sonnet:price_per_1k_input", "anthropic/sonnet:price_per_1k_output"]);
  const after = JSON.parse(text);
  assert.equal(after.models[0].price_per_1k_input, 0.002);
  assert.equal(after.models[0].price_per_1k_output, 0.01);
  assert.equal(after.models[1].price_per_1k_output, 0.01, "the neighbouring model is untouched");
  assert.ok(text.includes('"flags": ["new", "paid-addon"]'), "inline array formatting survives");
  assert.equal(before.split("\n").length, text.split("\n").length);
});

test("syncCatalogPrices keeps CRLF, is a no-op when already in sync, and skips exempt statuses", () => {
  const crlf = catalogText("\r\n");
  const { text } = syncCatalogPrices(crlf, baseDoc());
  assert.equal(text.split("\r\n").length, crlf.split("\r\n").length);
  assert.ok(!/[^\r]\n/.test(text), "no bare LF introduced");
  assert.equal(syncCatalogPrices(text, baseDoc()).changes.length, 0, "idempotent");
  const d = baseDoc();
  d.models["local:7b"].output_per_1k = 0; // status "free": never synced
  d.models["openrouter/auto"].status = "estimate";
  assert.equal(syncCatalogPrices(crlf, d).changes.filter((c) => c.name !== "anthropic/sonnet").length, 0);
});

test("syncCatalogPrices only matches a model's own field, never a neighbour's, when the model lacks it", () => {
  const d = baseDoc();
  d.models["openrouter/auto"] = { output_per_1k: 0.003, status: "active", litellm_key: "x" };
  const { text } = syncCatalogPrices(catalogText(), d);
  const after = JSON.parse(text);
  assert.equal("price_per_1k_output" in after.models[2], false);
  assert.equal(after.models[3].price_per_1k_output, 0.5);
});

test("the real catalog baseline is in sync with the real pricing.json", () => {
  const doc = JSON.parse(readFileSync(DEFAULT_FILE, "utf8"));
  const { changes } = syncCatalogPrices(readFileSync(DEFAULT_CATALOG, "utf8"), doc);
  assert.deepEqual(changes, [], "run: node scripts/pricing/update-pricing.mjs --source-file <litellm.json>, or edit the catalog price fields");
});

test("main() syncs the catalog alongside pricing.json", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pricing-"));
  const file = path.join(dir, "pricing.json"), src = path.join(dir, "up.json"), cat = path.join(dir, "cat.json");
  writeFileSync(file, serialize(baseDoc()));
  writeFileSync(cat, catalogText());
  const up = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`filler${i}`, {}]));
  Object.assign(up, baseUp()); up.gpt.output_cost_per_token = 1.5e-5;
  writeFileSync(src, JSON.stringify(up));
  const log = console.log; console.log = () => {};
  try { assert.equal(await main(["--file", file, "--catalog", cat, "--no-watch", "--source-file", src, "--today", TODAY]), 0); }
  finally { console.log = log; }
  assert.equal(JSON.parse(readFileSync(file, "utf8")).models["openai/gpt"].output_per_1k, 0.015);
  const c = JSON.parse(readFileSync(cat, "utf8"));
  assert.equal(c.models[0].price_per_1k_output, 0.01); // sonnet: drift corrected
  assert.equal(c.models[1].price_per_1k_output, 0.015); // gpt: follows the new price
});
