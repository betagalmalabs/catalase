// node --test scripts/pricing/new-models.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  normalizeName, knownNames, findNewModels, markSeen, renderNewModels, catalaseId,
} from "./new-models.mjs";
import { DEFAULT_FILE, DEFAULT_CATALOG, DEFAULT_WATCH } from "./update-pricing.mjs";

const watch = (extra = {}) => ({
  modes: ["chat", "responses"],
  groups: [
    { label: "Anthropic", litellm_provider: "anthropic", id_prefix: "anthropic/" },
    { label: "Z.ai (Zhipu)", litellm_provider: "zai", id_prefix: "zhipu/", strip_prefix: "zai/" },
    { label: "Amazon (Bedrock id)", litellm_provider: "bedrock_converse", key_regex: "^global\\.amazon\\.", reach: "openrouter-only" },
  ],
  ignore_patterns: ["-\\d{8}$", "audio", "-latest$"],
  seen: [],
  ...extra,
});
const entry = (provider, o = 1e-5, i = 2e-6, mode = "chat") => ({ litellm_provider: provider, mode, input_cost_per_token: i, output_cost_per_token: o });
const pricing = { models: { "anthropic/claude-known": { status: "active", litellm_key: "claude-known" } } };
const catalog = { models: [{ id: "zhipu/glm-5-2" }] };

test("names compare across the dot/dash and provider-prefix differences between LiteLLM and the catalog", () => {
  assert.equal(normalizeName("gpt-6.1-sol"), normalizeName("openai/gpt-6-1-sol"));
  assert.equal(normalizeName("zai/glm-5.2"), normalizeName("zhipu/glm-5-2"));
  assert.equal(normalizeName("gemini/gemini-3.8-flash"), normalizeName("gemini/gemini-3-8-flash"));
});

test("a new model from a watched vendor is reported once, with its price and a Catalase id", () => {
  const up = { "claude-new": entry("anthropic", 2e-5, 4e-6) };
  const { fresh } = findNewModels(up, watch(), knownNames(pricing, catalog));
  assert.equal(fresh.length, 1);
  assert.deepEqual([fresh[0].id, fresh[0].output_per_1k, fresh[0].input_per_1k], ["anthropic/claude-new", 0.02, 0.004]);
});

test("seen, already-priced and already-in-catalog models are not reported", () => {
  const up = {
    "claude-seen": entry("anthropic"), "claude-known": entry("anthropic"),
    "zai/glm-5.2": entry("zai"), "claude-new": entry("anthropic"),
  };
  const { fresh, candidates } = findNewModels(up, watch({ seen: ["claude-seen"] }), knownNames(pricing, catalog));
  assert.deepEqual(fresh.map((m) => m.key), ["claude-new"]);
  assert.equal(candidates.length, 4, "known/seen keys still count as candidates so they get marked reviewed");
});

test("resellers, other modes and ignored variants never match", () => {
  const up = {
    "azure_ai/claude-new": entry("azure_ai"),            // reseller: wrong litellm_provider
    "claude-embed": entry("anthropic", 1e-5, 1e-5, "embedding"), // wrong mode
    "claude-x-20261201": entry("anthropic"),             // dated snapshot
    "claude-x-audio": entry("anthropic"),                // ignored word
    "claude-x-latest": entry("anthropic"),               // alias
    "claude-real": entry("anthropic"),
  };
  assert.deepEqual(findNewModels(up, watch(), knownNames(pricing, catalog)).fresh.map((m) => m.key), ["claude-real"]);
});

test("the Amazon group only matches global.amazon.* ids and is marked OpenRouter-only with no pricing snippet", () => {
  const up = { "global.amazon.ergo-1.0": entry("bedrock_converse", 3e-6, 1e-6), "us.amazon.ergo-1.0": entry("bedrock_converse"), "global.anthropic.claude": entry("bedrock_converse") };
  const { fresh } = findNewModels(up, watch(), knownNames(pricing, catalog));
  assert.deepEqual(fresh.map((m) => [m.key, m.reach, m.id]), [["global.amazon.ergo-1.0", "openrouter-only", null]]);
  const md = renderNewModels(fresh);
  assert.match(md, /reachable through OpenRouter/);
  assert.ok(!md.includes("```"), "no paste-ready entry for a model Catalase cannot call directly");
});

test("zai keys are offered under the zhipu/ prefix", () => {
  assert.equal(catalaseId("zai/glm-9", { id_prefix: "zhipu/", strip_prefix: "zai/" }), "zhipu/glm-9");
  assert.equal(catalaseId("gemini/gemini-9", { id_prefix: "" }), "gemini/gemini-9");
});

test("junk upstream entries and missing prices do not crash the watch", () => {
  const up = { a: null, b: "x", c: 5, "claude-free": { litellm_provider: "anthropic", mode: "chat" } };
  const { fresh } = findNewModels(up, watch(), knownNames(pricing, catalog));
  assert.deepEqual(fresh.map((m) => [m.key, m.output_per_1k]), [["claude-free", null]]);
  assert.ok(!renderNewModels(fresh).includes("```"), "no snippet when there is no output price");
});

test("markSeen is sorted, de-duplicated, and only moves as_of when something was added", () => {
  const w = { as_of: "2026-01-01", seen: ["b", "a"] };
  assert.deepEqual(markSeen(w, ["c", "a"], "2026-12-11"), { as_of: "2026-12-11", seen: ["a", "b", "c"] });
  assert.equal(markSeen(w, ["a"], "2026-12-11").as_of, "2026-01-01");
});

test("nothing new renders as an empty section", () => {
  assert.equal(renderNewModels([]), "");
});

test("the real watch.json is well-formed, seeded, and covers every vendor Catalase has a provider for", () => {
  const w = JSON.parse(readFileSync(DEFAULT_WATCH, "utf8"));
  assert.ok(w.seen.length > 50, "watch.json has not been seeded: run update-pricing.mjs --seed-watch");
  assert.deepEqual([...w.seen].sort(), w.seen, "seen must stay sorted so diffs are reviewable");
  for (const g of w.groups) assert.ok(g.label && g.litellm_provider, "group needs a label and litellm_provider");
  for (const p of ["anthropic", "openai", "gemini", "zai"]) assert.ok(w.groups.some((g) => g.litellm_provider === p), `${p} is not watched`);
  for (const rx of w.ignore_patterns) new RegExp(rx, "i"); // every pattern compiles
});

test("every model Catalase prices as active is also marked reviewed or known (the watch never re-reports our own models)", () => {
  const doc = JSON.parse(readFileSync(DEFAULT_FILE, "utf8"));
  const cat = JSON.parse(readFileSync(DEFAULT_CATALOG, "utf8"));
  const known = knownNames(doc, cat);
  for (const [id, e] of Object.entries(doc.models)) {
    assert.ok(known.has(normalizeName(id)), id);
    if (e.litellm_key) assert.ok(known.has(normalizeName(e.litellm_key)), e.litellm_key);
  }
});
