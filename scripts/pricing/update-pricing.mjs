#!/usr/bin/env node
// Refreshes packages/ai-backend/data/pricing.json from LiteLLM's published
// price file, and reports how stale the file is.
//
//   node scripts/pricing/update-pricing.mjs [--file F] [--report R] [--today D]
//                                           [--source-file S] [--dry-run]
//   node scripts/pricing/update-pricing.mjs --check [--file F] [--today D]
//   node scripts/pricing/update-pricing.mjs --seed-watch --source-file S   // one-off: mark every current upstream model as reviewed
//
// Why this exists: the budget cap is enforced against pricing.json, so a wrong
// number silently enforces the wrong limit. Provider pricing pages are
// unstructured marketing HTML, so this reads one structured source instead
// and treats it as UNTRUSTED input: it only touches models marked "active",
// looks each one up by an exact key (never a suffix match: LiteLLM also lists
// resellers at different prices), refuses any single change of more than
// MAX_RATIO, and only bumps last_verified when every active model was
// confirmed. It never commits; the workflow opens a pull request for review.
//
// Exit codes: 0 ok, 1 hard error (nothing written), 3 written but needs a
// human (a model was missing upstream or a rate was refused).

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { findNewModels, knownNames, markSeen, renderNewModels } from "./new-models.mjs";

export const DEFAULT_SOURCE_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const DEFAULT_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../packages/ai-backend/data/pricing.json",
);
export const DEFAULT_CATALOG = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../packages/ai-backend/data/model_catalog_baseline.json",
);
export const DEFAULT_WATCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "watch.json");
// Statuses whose catalog price fields are not meant to equal pricing.json.
export const CATALOG_SYNC_SKIP = new Set(["free", "subscription", "estimate"]);
export const MAX_RATIO = 10; // refuse a single change bigger than 10x either way
export const BUMP_AFTER_DAYS = 30; // re-stamp last_verified at most monthly when nothing changed
export const DEPRECATION_WARN_DAYS = 45;
const MIN_UPSTREAM_ENTRIES = 500; // a truncated or wrong file has far fewer
const DAY_MS = 86_400_000;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** USD per token (LiteLLM) -> USD per 1K tokens, without float noise. */
export function perTokenToPer1k(perToken) {
  return Number((perToken * 1000).toPrecision(12));
}

export function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

export function addDays(iso, n) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Throws unless `upstream` looks like LiteLLM's price file. */
export function validateUpstream(upstream) {
  if (!upstream || typeof upstream !== "object" || Array.isArray(upstream)) {
    throw new Error("upstream price file is not a JSON object");
  }
  const n = Object.keys(upstream).length;
  if (n < MIN_UPSTREAM_ENTRIES) {
    throw new Error(`upstream price file has only ${n} entries (expected at least ${MIN_UPSTREAM_ENTRIES}); refusing to use it`);
  }
}

export function checkFreshness(doc, today) {
  const age = daysBetween(doc.last_verified, today);
  return { age, stale: age > doc.max_age_days, last_verified: doc.last_verified, max_age_days: doc.max_age_days };
}

/**
 * Pure planner: returns the updated document and a structured report. Never
 * mutates `doc` or `upstream`.
 */
export function planUpdate(doc, upstream, { today, maxRatio = MAX_RATIO, bumpAfterDays = BUMP_AFTER_DAYS } = {}) {
  const out = structuredClone(doc);
  const r = { changes: [], missing: [], anomalies: [], warnings: [], skipped: [], unchanged: [] };

  for (const [name, entry] of Object.entries(out.models)) {
    if (entry.status !== "active") {
      r.skipped.push({ name, status: entry.status });
      continue;
    }
    if (!entry.litellm_key) {
      r.missing.push({ name, reason: "active model has no litellm_key" });
      continue;
    }
    const up = Object.hasOwn(upstream, entry.litellm_key) ? upstream[entry.litellm_key] : undefined;
    if (!up || typeof up !== "object") {
      r.missing.push({ name, reason: `"${entry.litellm_key}" not found upstream (renamed, removed or shut down?)` });
      continue;
    }

    const rawOut = up.output_cost_per_token;
    if (!isNum(rawOut) || rawOut <= 0) {
      r.anomalies.push({ name, reason: `upstream output price is not a positive number (${JSON.stringify(rawOut)}); kept ${entry.output_per_1k}` });
      continue;
    }
    const newOut = perTokenToPer1k(rawOut);
    const oldOut = entry.output_per_1k;
    if (oldOut > 0 && (newOut / oldOut > maxRatio || newOut / oldOut < 1 / maxRatio)) {
      r.anomalies.push({ name, reason: `output ${oldOut} -> ${newOut} per 1K is a ${(newOut / oldOut).toPrecision(3)}x change, over the ${maxRatio}x limit; kept ${oldOut}` });
      continue;
    }

    let changed = false;
    if (newOut !== oldOut) {
      r.changes.push({ name, field: "output_per_1k", from: oldOut, to: newOut });
      entry.output_per_1k = newOut;
      changed = true;
    }
    const rawIn = up.input_cost_per_token;
    if (isNum(rawIn) && rawIn >= 0) {
      const newIn = perTokenToPer1k(rawIn);
      if (newIn !== entry.input_per_1k) {
        r.changes.push({ name, field: "input_per_1k", from: entry.input_per_1k ?? null, to: newIn });
        entry.input_per_1k = newIn;
        changed = true;
      }
    }
    if (!changed) r.unchanged.push(name);

    // Informational only: LiteLLM's dates are not authoritative (they can
    // disagree with the provider's own page), so these never change a status.
    if (typeof up.deprecation_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(up.deprecation_date)
        && up.deprecation_date <= addDays(today, DEPRECATION_WARN_DAYS)) {
      r.warnings.push({ name, reason: `LiteLLM lists a deprecation date of ${up.deprecation_date}; check the provider's own deprecations page` });
    }
    const longCtx = Object.keys(up).filter((k) => /^output_cost_per_token_above_\d+k_tokens$/.test(k));
    if (longCtx.length) {
      r.warnings.push({ name, reason: `has a higher long-context output rate upstream (${longCtx.join(", ")}) that this file does not model` });
    }
  }

  r.verifiedAll = r.missing.length === 0 && r.anomalies.length === 0;
  r.needsAttention = !r.verifiedAll;
  r.bumped = false;
  if (r.verifiedAll && (r.changes.length > 0 || daysBetween(out.last_verified, today) >= bumpAfterDays)) {
    if (out.last_verified !== today) {
      out.last_verified = today;
      r.bumped = true;
    }
  }
  return { doc: out, report: r };
}

/**
 * The model catalog repeats prices (price_per_1k_input/output). Nothing reads
 * them today, but a second copy that drifts is how the table ended up with
 * Opus 4.7 at 3x its real price, so they are rewritten from pricing.json.
 * Edits only the number on each line so the rest of the file (inline arrays,
 * line endings) is untouched. Returns { text, changes }.
 */
export function syncCatalogPrices(catalogText, pricingDoc) {
  const catalog = JSON.parse(catalogText);
  const changes = [];
  let text = catalogText;
  for (const m of catalog.models ?? []) {
    const e = pricingDoc.models[m.id];
    if (!e || CATALOG_SYNC_SKIP.has(e.status)) continue;
    for (const [field, key] of [["price_per_1k_input", "input_per_1k"], ["price_per_1k_output", "output_per_1k"]]) {
      if (!(field in m) || !isNum(e[key]) || m[field] === e[key]) continue;
      const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`("id":\\s*"${esc(m.id)}"[\\s\\S]*?"${field}":\\s*)(-?[0-9.eE+-]+)`);
      if (!re.test(text)) throw new Error(`catalog: cannot find ${field} for ${m.id}`);
      text = text.replace(re, (_, pre) => `${pre}${e[key]}`);
      changes.push({ name: m.id, field, from: m[field], to: e[key] });
    }
  }
  if (changes.length) JSON.parse(text); // never write a file that no longer parses
  return { text, changes };
}

/** Canonical file text, keeping the original's line endings so the diff is only the real change. */
export function serialize(doc, originalText = "") {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  return originalText.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
}

export function renderReport(report, doc, { today, sourceUrl, catalogChanges = [] }) {
  const L = [];
  const row = (...c) => `| ${c.join(" | ")} |`;
  L.push(`Automated pricing refresh (${today}) from \`${sourceUrl}\`.`, "");
  if (report.needsAttention) {
    L.push("**Needs a human: not every active model could be confirmed, so `last_verified` was NOT bumped.**", "");
  } else {
    L.push(report.bumped
      ? `Every active model was confirmed. \`last_verified\` is now ${today}.`
      : `Every active model was confirmed. \`last_verified\` was not changed (${doc.last_verified}).`, "");
  }
  if (report.changes.length) {
    L.push("### Changes", "", row("Model", "Field", "Old (USD/1K)", "New (USD/1K)"), row("---", "---", "---", "---"));
    for (const c of report.changes) L.push(row(`\`${c.name}\``, c.field, c.from ?? "-", c.to));
    L.push("");
  } else {
    L.push("No price changes.", "");
  }
  if (catalogChanges.length) {
    L.push("### Catalog price fields synced", "", "`model_catalog_baseline.json` repeats prices; these were rewritten to match `pricing.json`.", "");
    for (const c of catalogChanges) L.push(`- \`${c.name}\` ${c.field}: ${c.from} -> ${c.to}`);
    L.push("");
  }
  const section = (title, items) => {
    if (!items.length) return;
    L.push(`### ${title}`, "");
    for (const i of items) L.push(`- \`${i.name}\`: ${i.reason}`);
    L.push("");
  };
  section("Refused or missing (needs a human)", [...report.anomalies, ...report.missing]);
  section("Warnings (unverified, check the provider)", report.warnings);
  if (report.skipped.length) {
    const by = {};
    for (const s of report.skipped) (by[s.status] ??= []).push(`\`${s.name}\``);
    L.push("### Not refreshed by design", "");
    for (const [status, names] of Object.entries(by)) L.push(`- ${status}: ${names.join(", ")}`);
    L.push("");
  }
  L.push("### Before merging", "",
    "- For every changed output rate, compare it with the provider's own pricing page. The source here is a community-maintained file.",
    "- This file feeds the budget cap: a wrong number silently enforces the wrong limit.");
  return `${L.join("\n")}\n`;
}

async function loadUpstream({ sourceFile, sourceUrl }) {
  if (sourceFile) return JSON.parse(readFileSync(sourceFile, "utf8"));
  let res;
  try {
    res = await fetch(sourceUrl, { signal: AbortSignal.timeout(60_000) });
  } catch (err) {
    // "fetch failed" alone is useless in a CI log; the reason is on err.cause.
    throw new Error(`fetching ${sourceUrl} failed: ${err.cause?.message ?? err.message}`);
  }
  if (!res.ok) throw new Error(`fetching ${sourceUrl} failed: HTTP ${res.status}`);
  return res.json();
}

function parseArgs(argv) {
  const a = { file: DEFAULT_FILE, catalog: DEFAULT_CATALOG, watch: DEFAULT_WATCH, sourceUrl: DEFAULT_SOURCE_URL, today: new Date().toISOString().slice(0, 10) };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${k} needs a value`); return argv[++i]; };
    if (k === "--check") a.check = true;
    else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--file") a.file = path.resolve(val());
    else if (k === "--catalog") a.catalog = path.resolve(val());
    else if (k === "--no-catalog") a.catalog = null;
    else if (k === "--watch") a.watch = path.resolve(val());
    else if (k === "--no-watch") a.watch = null;
    else if (k === "--seed-watch") a.seedWatch = true;
    else if (k === "--report") a.report = path.resolve(val());
    else if (k === "--today") a.today = val();
    else if (k === "--source-file") a.sourceFile = path.resolve(val());
    else if (k === "--source-url") a.sourceUrl = val();
    else throw new Error(`unknown argument: ${k}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.today)) throw new Error(`--today must be YYYY-MM-DD, got ${a.today}`);
  return a;
}

export async function main(argv) {
  const args = parseArgs(argv);
  const original = readFileSync(args.file, "utf8");
  const doc = JSON.parse(original);

  if (args.check) {
    const f = checkFreshness(doc, args.today);
    // key=value lines: append straight to $GITHUB_OUTPUT.
    console.log(`age=${f.age}\nstale=${f.stale ? 1 : 0}\nlast_verified=${f.last_verified}\nmax_age_days=${f.max_age_days}`);
    return 0;
  }

  const upstream = await loadUpstream(args);
  validateUpstream(upstream);
  const { doc: next, report } = planUpdate(doc, upstream, { today: args.today });
  let catalogText = null, catalogChanges = [], catalogOriginal = null;
  if (args.catalog) {
    catalogOriginal = readFileSync(args.catalog, "utf8");
    ({ text: catalogText, changes: catalogChanges } = syncCatalogPrices(catalogOriginal, next));
  }
  let watchText = null, watchOriginal = null, newModelsMd = "";
  if (args.watch) {
    watchOriginal = readFileSync(args.watch, "utf8");
    const watch = JSON.parse(watchOriginal);
    const catalogDoc = JSON.parse(catalogOriginal ?? (args.catalog === null ? "null" : readFileSync(DEFAULT_CATALOG, "utf8")));
    const { fresh, candidates } = findNewModels(upstream, watch, knownNames(next, catalogDoc));
    if (args.seedWatch) console.log(`Seeding the new-model watch with ${candidates.length} current upstream models (nothing reported).`);
    else newModelsMd = renderNewModels(fresh);
    watchText = serialize(markSeen(watch, candidates, args.today), watchOriginal);
  }
  const md = renderReport(report, next, { today: args.today, sourceUrl: args.sourceFile ?? args.sourceUrl, catalogChanges }) + (newModelsMd ? `\n${newModelsMd}` : "");
  if (args.report) writeFileSync(args.report, md);
  const text = serialize(next, original);
  if (!args.dryRun && text !== original) writeFileSync(args.file, text);
  if (!args.dryRun && catalogText !== null && catalogText !== catalogOriginal) writeFileSync(args.catalog, catalogText);
  if (!args.dryRun && watchText !== null && watchText !== watchOriginal) writeFileSync(args.watch, watchText);

  console.log(md);
  console.log(args.dryRun ? "(dry run: nothing written)" : text !== original || catalogChanges.length || (watchText !== null && watchText !== watchOriginal) ? "Wrote updated file(s)." : "No change to the files.");
  return report.needsAttention ? 3 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => { console.error(`update-pricing: ${err.message}`); process.exit(1); },
  );
}
