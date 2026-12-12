// New-model watch: which models has an upstream vendor shipped that Catalase
// has neither priced nor reviewed yet?
//
// Pure functions only (no I/O); update-pricing.mjs reads and writes the files.
// "Reviewed" is a checked-in list (watch.json "seen"): a model is reported once
// the job's pull request is merged, and keeps coming back in each week's pull
// request until then. Upstream is LiteLLM's published price file, the same
// untrusted source as the price refresh.

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** Comparable form of a model name: provider prefix dropped, separators unified.
 *  "openai/gpt-6-1-sol" and LiteLLM's "gpt-6.1-sol" both become "gpt-6-1-sol". */
export function normalizeName(name) {
  return String(name)
    .toLowerCase()
    .replace(/^(anthropic|openai|gemini|google|zhipu|zai|groq|xai|openrouter)\//, "")
    .replace(/[.\-_]+/g, "-");
}

/** Every name Catalase already knows: pricing.json ids and litellm_keys, and the catalog's ids. */
export function knownNames(pricingDoc, catalogDoc) {
  const out = new Set();
  for (const [id, e] of Object.entries(pricingDoc.models)) {
    out.add(normalizeName(id));
    if (e.litellm_key) out.add(normalizeName(e.litellm_key));
  }
  for (const m of catalogDoc?.models ?? []) out.add(normalizeName(m.id));
  return out;
}

/** The Catalase model id a LiteLLM key would be offered as, for the paste-ready snippet. */
export function catalaseId(key, group) {
  const stripped = group.strip_prefix && key.startsWith(group.strip_prefix) ? key.slice(group.strip_prefix.length) : key;
  return `${group.id_prefix ?? ""}${stripped}`;
}

/**
 * @returns {{ fresh: object[], candidates: string[] }}
 *   fresh      - candidates that are not seen and not already known (to report)
 *   candidates - every key matching the watch rules (to add to `seen`)
 */
export function findNewModels(upstream, watch, known) {
  const seen = new Set(watch.seen ?? []);
  const ignore = new RegExp((watch.ignore_patterns ?? []).join("|") || "$^", "i");
  const modes = new Set(watch.modes ?? ["chat", "responses"]);
  const fresh = [];
  const candidates = [];
  for (const [key, v] of Object.entries(upstream)) {
    if (!v || typeof v !== "object") continue;
    const group = watch.groups.find(
      (g) => v.litellm_provider === g.litellm_provider && (!g.key_regex || new RegExp(g.key_regex).test(key)),
    );
    if (!group || !modes.has(v.mode) || ignore.test(key)) continue;
    candidates.push(key);
    if (seen.has(key) || known.has(normalizeName(key))) continue;
    const per1k = (x) => (isNum(x) ? Number((x * 1000).toPrecision(12)) : null);
    fresh.push({
      key,
      vendor: group.label,
      reach: group.reach ?? "native",
      id: group.reach === "openrouter-only" ? null : catalaseId(key, group),
      input_per_1k: per1k(v.input_cost_per_token),
      output_per_1k: per1k(v.output_cost_per_token),
      deprecation_date: typeof v.deprecation_date === "string" ? v.deprecation_date : null,
    });
  }
  fresh.sort((a, b) => a.vendor.localeCompare(b.vendor) || a.key.localeCompare(b.key));
  return { fresh, candidates };
}

/** New watch document with `seen` extended (sorted, de-duplicated). `as_of` moves only if something was added. */
export function markSeen(watch, keys, today) {
  const merged = [...new Set([...(watch.seen ?? []), ...keys])].sort();
  const added = merged.length !== (watch.seen ?? []).length;
  return { ...watch, as_of: added ? today : watch.as_of, seen: merged };
}

export function renderNewModels(fresh) {
  if (!fresh.length) return "";
  const perM = (x) => (x === null ? "?" : `$${Number((x * 1000).toPrecision(6))}`);
  const L = ["### New upstream models (not in Catalase yet)", "",
    "Vendors Catalase supports shipped these since the last review. Nothing was added automatically: decide which to offer, then add them to the model catalog and `pricing.json`. Merging this pull request marks them reviewed.", "",
    "| Vendor | Upstream key | In / out per 1M | Note |", "| --- | --- | --- | --- |"];
  for (const m of fresh) {
    const note = [m.deprecation_date ? `upstream deprecation ${m.deprecation_date} (verify)` : "",
      m.reach === "openrouter-only" ? "no direct provider in Catalase; reachable through OpenRouter" : ""].filter(Boolean).join("; ");
    L.push(`| ${m.vendor} | \`${m.key}\` | ${perM(m.input_per_1k)} / ${perM(m.output_per_1k)} | ${note} |`);
  }
  const snippets = fresh.filter((m) => m.id && m.output_per_1k && m.output_per_1k > 0).map((m) => {
    const entry = { output_per_1k: m.output_per_1k, ...(m.input_per_1k !== null && { input_per_1k: m.input_per_1k }), status: "active", litellm_key: m.key };
    return `"${m.id}": ${JSON.stringify(entry)}`;
  });
  if (snippets.length) L.push("", "Paste-ready `pricing.json` entries (check the id matches what the provider actually accepts; some catalog ids use dashes where the provider uses dots):", "", "```", ...snippets, "```");
  L.push("");
  return L.join("\n");
}
