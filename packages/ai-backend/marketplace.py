"""Marketplace: Model Catalog (TODO.md Phase 1, "Marketplace: Model
Catalog") — a curated, browsable catalog of open-source local LLMs with
hardware-fit badges, layered on top of the existing Ollama integration
(ollama_client.py). Installing a model reuses Ollama's own pull flow; this
module adds curation (which models to list, with what description/tags)
and per-request hardware-fit classification (system_profile.py) — no new
download infrastructure.

Community-contributed agents (a second, later Marketplace tab) are
explicitly MVP+ scope, deferred — see TODO.md Phase 4, "Marketplace:
Community Agents". Nothing in this module handles agents.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from system_profile import HardwareProfile, classify_fit, detect_hardware


@dataclass(frozen=True)
class CatalogModel:
    id: str
    name: str
    ollama_tag: str
    description: str
    size_gb: float
    tags: tuple[str, ...]
    min_ram_gb: float
    recommended_ram_gb: float
    min_vram_gb: float = 0.0
    recommended_vram_gb: float = 0.0
    # Provenance (added for the dynamic catalog, model_discovery.py):
    # "curated" = hand-authored below, "ollama"/"huggingface" = fetched at
    # runtime. Both default so every existing CATALOG entry below needs zero
    # changes -- they're all implicitly curated+verified, same as before
    # this field existed. `verified` formalizes what
    # _synthesize_uncataloged_listing() already expressed informally via its
    # "uncataloged" tag: a real signal the renderer/reputability filter can
    # act on instead of guessing from tags.
    source: str = "curated"
    verified: bool = True


# Curated by Catalase, not community-submitted (MVP scope) — a small,
# hand-picked set of well-known coding-focused open-source models. Extend
# this list as new models are vetted; requirement numbers are the models'
# own published minimums/recommendations (vendor docs / Ollama model
# library pages), not benchmarked in-repo.
CATALOG: tuple[CatalogModel, ...] = (
    CatalogModel(
        id="qwen2.5-coder-1.5b",
        name="Qwen2.5-Coder 1.5B",
        ollama_tag="qwen2.5-coder:1.5b",
        description="Smallest coding model in the catalog — fast local autocomplete on modest hardware.",
        size_gb=1.0,
        tags=("coding", "autocomplete", "small"),
        min_ram_gb=2.0,
        recommended_ram_gb=4.0,
    ),
    CatalogModel(
        id="qwen2.5-coder-7b",
        name="Qwen2.5-Coder 7B",
        ollama_tag="qwen2.5-coder:7b",
        description="Catalase's default REALTIME-tier model — balanced speed and quality for inline suggestions.",
        size_gb=4.7,
        tags=("coding", "autocomplete", "default"),
        min_ram_gb=8.0,
        recommended_ram_gb=8.0,
        min_vram_gb=4.0,
        recommended_vram_gb=8.0,
    ),
    CatalogModel(
        id="llama3.1-8b",
        name="Llama 3.1 8B",
        ollama_tag="llama3.1:8b",
        description="General-purpose local model, used as Catalase's STANDARD-tier chat model.",
        size_gb=4.9,
        tags=("general", "chat"),
        min_ram_gb=8.0,
        recommended_ram_gb=16.0,
        min_vram_gb=6.0,
        recommended_vram_gb=8.0,
    ),
    CatalogModel(
        id="deepseek-coder-v2-16b",
        name="DeepSeek-Coder-V2 16B",
        ollama_tag="deepseek-coder-v2:16b",
        description="Larger coding-specialist model — stronger quality for refactors and multi-file reasoning, needs more headroom.",
        size_gb=9.5,
        tags=("coding", "large"),
        min_ram_gb=16.0,
        recommended_ram_gb=32.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="mistral-7b",
        name="Mistral 7B",
        ollama_tag="mistral:7b",
        description="General-purpose model, CPU-friendly — a reasonable pick on machines without a dedicated GPU.",
        size_gb=4.1,
        tags=("general", "chat"),
        min_ram_gb=8.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="llama3.1-70b",
        name="Llama 3.1 70B",
        ollama_tag="llama3.1:70b",
        description="Large general-purpose model — highest quality in the catalog, requires substantial RAM/VRAM.",
        size_gb=40.0,
        tags=("general", "large"),
        min_ram_gb=40.0,
        recommended_ram_gb=64.0,
        min_vram_gb=24.0,
        recommended_vram_gb=48.0,
    ),
    # Gemma 4 (Google, Apache 2.0, April 2026). Tags verified against the
    # live ollama.com library, not taken from an announcement post. The "e"
    # sizes are effective-parameter edge builds; 26b is MoE (4B active) so it
    # runs far lighter than its name suggests, which is why its RAM floor is
    # well below the 31B dense model's.
    CatalogModel(
        id="gemma4-e2b",
        name="Gemma 4 E2B",
        ollama_tag="gemma4:e2b",
        description="Google's smallest Gemma 4 edge model — runs on modest laptops, multimodal with tool calling.",
        size_gb=1.8,
        tags=("general", "small", "multimodal"),
        min_ram_gb=3.0,
        recommended_ram_gb=4.0,
    ),
    CatalogModel(
        id="gemma4-e4b",
        name="Gemma 4 E4B",
        ollama_tag="gemma4:e4b",
        description="Gemma 4's on-device default — the balance point for laptops without a discrete GPU.",
        size_gb=3.1,
        tags=("general", "small", "multimodal"),
        min_ram_gb=6.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="gemma4-12b",
        name="Gemma 4 12B",
        ollama_tag="gemma4:12b",
        description="Unified mid-size Gemma 4 with native audio input — strong general reasoning and coding.",
        size_gb=7.2,
        tags=("general", "chat", "multimodal"),
        min_ram_gb=12.0,
        recommended_ram_gb=16.0,
        min_vram_gb=8.0,
        recommended_vram_gb=12.0,
    ),
    CatalogModel(
        id="gemma4-26b",
        name="Gemma 4 26B (MoE)",
        ollama_tag="gemma4:26b",
        description="Mixture-of-experts Gemma 4 — 26B total but only ~4B active per token, so it punches above its memory cost.",
        size_gb=15.0,
        tags=("general", "large", "multimodal"),
        min_ram_gb=20.0,
        recommended_ram_gb=32.0,
        min_vram_gb=12.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="gemma4-31b",
        name="Gemma 4 31B",
        ollama_tag="gemma4:31b",
        description="Dense Gemma 4 flagship — highest quality in the family, workstation-class hardware required.",
        size_gb=19.0,
        tags=("general", "large", "multimodal"),
        min_ram_gb=32.0,
        recommended_ram_gb=48.0,
        min_vram_gb=20.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="phi3.5-mini",
        name="Phi-3.5 Mini",
        ollama_tag="phi3.5:3.8b",
        description="Microsoft's compact model, punches above its size for reasoning and coding on constrained hardware.",
        size_gb=2.2,
        tags=("general", "coding", "small"),
        min_ram_gb=4.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="codellama-13b",
        name="Code Llama 13B",
        ollama_tag="codellama:13b",
        description="Meta's coding-specialist model — solid all-rounder for completion, explanation, and translation tasks.",
        size_gb=7.4,
        tags=("coding", "chat"),
        min_ram_gb=12.0,
        recommended_ram_gb=16.0,
        min_vram_gb=8.0,
        recommended_vram_gb=10.0,
    ),
    CatalogModel(
        id="starcoder2-15b",
        name="StarCoder2 15B",
        ollama_tag="starcoder2:15b",
        description="BigCode's coding-specialist model, trained on The Stack v2 — strong at multi-language completion.",
        size_gb=9.1,
        tags=("coding", "large"),
        min_ram_gb=16.0,
        recommended_ram_gb=24.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="deepseek-r1-8b",
        name="DeepSeek-R1 8B",
        ollama_tag="deepseek-r1:8b",
        description="Distilled reasoning model — strong step-by-step problem solving in a mid-size footprint.",
        size_gb=4.9,
        tags=("reasoning", "chat"),
        min_ram_gb=8.0,
        recommended_ram_gb=16.0,
        min_vram_gb=6.0,
        recommended_vram_gb=8.0,
    ),
    CatalogModel(
        id="qwen2.5-coder-32b",
        name="Qwen2.5-Coder 32B",
        ollama_tag="qwen2.5-coder:32b",
        description="Qwen's largest coding tier — near state-of-the-art open coding quality, needs serious headroom.",
        size_gb=19.0,
        tags=("coding", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),

    # --- Expanded catalog (2026-09) ---------------------------------------
    # Every tag below was checked live against ollama.com/library/<name>/tags
    # (HTTP 200 + the exact tag string present) before being added, the same
    # verification standard used for the original list and for Gemma 4
    # earlier — none of this is taken from a blog post or announcement.

    CatalogModel(
        id="qwen3-coder-30b",
        name="Qwen3-Coder 30B (MoE)",
        ollama_tag="qwen3-coder:30b",
        description="Qwen's current-generation coding MoE — strong quality with far lighter active-parameter cost than its total size implies.",
        size_gb=18.0,
        tags=("coding", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="gpt-oss-20b",
        name="GPT-OSS 20B",
        ollama_tag="gpt-oss:20b",
        description="OpenAI's open-weight release — general-purpose chat and reasoning at a mid-size footprint.",
        size_gb=13.0,
        tags=("general", "chat"),
        min_ram_gb=16.0,
        recommended_ram_gb=24.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="gpt-oss-120b",
        name="GPT-OSS 120B",
        ollama_tag="gpt-oss:120b",
        description="OpenAI's largest open-weight release — near-frontier quality, workstation-class hardware required.",
        size_gb=65.0,
        tags=("general", "large"),
        min_ram_gb=80.0,
        recommended_ram_gb=128.0,
        min_vram_gb=48.0,
        recommended_vram_gb=64.0,
    ),
    CatalogModel(
        id="llama3.2-1b",
        name="Llama 3.2 1B",
        ollama_tag="llama3.2:1b",
        description="Meta's smallest current Llama — edge/CPU-only devices, very fast but limited reasoning depth.",
        size_gb=1.3,
        tags=("general", "small"),
        min_ram_gb=2.0,
        recommended_ram_gb=4.0,
    ),
    CatalogModel(
        id="llama3.2-3b",
        name="Llama 3.2 3B",
        ollama_tag="llama3.2:3b",
        description="Meta's small general-purpose model — a solid laptop-friendly default for chat and light coding help.",
        size_gb=2.0,
        tags=("general", "small"),
        min_ram_gb=4.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="llama3.3-70b",
        name="Llama 3.3 70B",
        ollama_tag="llama3.3:70b",
        description="Meta's latest 70B-class model — Llama 3.1 70B-level quality at meaningfully lower inference cost.",
        size_gb=40.0,
        tags=("general", "large"),
        min_ram_gb=40.0,
        recommended_ram_gb=64.0,
        min_vram_gb=24.0,
        recommended_vram_gb=48.0,
    ),
    CatalogModel(
        id="mixtral-8x7b",
        name="Mixtral 8x7B",
        ollama_tag="mixtral:8x7b",
        description="Mistral's mixture-of-experts model — strong general quality at a lower active-parameter cost than a dense 47B model.",
        size_gb=26.0,
        tags=("general", "large"),
        min_ram_gb=32.0,
        recommended_ram_gb=48.0,
        min_vram_gb=20.0,
        recommended_vram_gb=32.0,
    ),
    CatalogModel(
        id="deepseek-r1-1.5b",
        name="DeepSeek-R1 1.5B",
        ollama_tag="deepseek-r1:1.5b",
        description="Smallest distilled DeepSeek-R1 — reasoning-style chain-of-thought on very modest hardware.",
        size_gb=1.1,
        tags=("reasoning", "small"),
        min_ram_gb=3.0,
        recommended_ram_gb=4.0,
    ),
    CatalogModel(
        id="deepseek-r1-14b",
        name="DeepSeek-R1 14B",
        ollama_tag="deepseek-r1:14b",
        description="Mid-size distilled DeepSeek-R1 — noticeably stronger step-by-step reasoning than the 8B tier.",
        size_gb=9.0,
        tags=("reasoning", "chat"),
        min_ram_gb=16.0,
        recommended_ram_gb=24.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="deepseek-r1-32b",
        name="DeepSeek-R1 32B",
        ollama_tag="deepseek-r1:32b",
        description="Large distilled DeepSeek-R1 — near the ceiling of what the distilled series offers for local reasoning.",
        size_gb=19.0,
        tags=("reasoning", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="deepseek-r1-70b",
        name="DeepSeek-R1 70B",
        ollama_tag="deepseek-r1:70b",
        description="Largest distilled DeepSeek-R1 — the strongest local reasoning quality in this catalog, workstation-class hardware required.",
        size_gb=40.0,
        tags=("reasoning", "large"),
        min_ram_gb=48.0,
        recommended_ram_gb=64.0,
        min_vram_gb=24.0,
        recommended_vram_gb=48.0,
    ),
    CatalogModel(
        id="phi3-mini",
        name="Phi-3 Mini",
        ollama_tag="phi3:3.8b",
        description="Microsoft's earlier compact model — smaller and faster than Phi-3.5, slightly lower quality.",
        size_gb=2.2,
        tags=("general", "coding", "small"),
        min_ram_gb=4.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="phi3-medium",
        name="Phi-3 Medium",
        ollama_tag="phi3:14b",
        description="Mid-size Phi-3 — a step up in reasoning quality from Phi-3 Mini for a moderate size increase.",
        size_gb=7.9,
        tags=("general", "chat"),
        min_ram_gb=12.0,
        recommended_ram_gb=16.0,
        min_vram_gb=8.0,
        recommended_vram_gb=10.0,
    ),
    CatalogModel(
        id="phi4-14b",
        name="Phi-4 14B",
        ollama_tag="phi4:14b",
        description="Microsoft's current-generation Phi — strong reasoning and coding quality for its size class.",
        size_gb=9.1,
        tags=("general", "coding", "chat"),
        min_ram_gb=16.0,
        recommended_ram_gb=24.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="codegemma-7b",
        name="CodeGemma 7B",
        ollama_tag="codegemma:7b",
        description="Google's coding-specialist Gemma variant — a lighter-weight alternative to the larger coding models here.",
        size_gb=5.0,
        tags=("coding", "chat"),
        min_ram_gb=8.0,
        recommended_ram_gb=16.0,
        min_vram_gb=4.0,
        recommended_vram_gb=8.0,
    ),
    CatalogModel(
        id="wizardcoder-33b",
        name="WizardCoder 33B",
        ollama_tag="wizardcoder:33b",
        description="Instruction-tuned coding specialist — an older but still capable large coding model.",
        size_gb=18.0,
        tags=("coding", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="yi-9b",
        name="Yi 9B",
        ollama_tag="yi:9b",
        description="01.AI's general-purpose bilingual (English/Chinese) model — a solid mid-size chat option.",
        size_gb=5.0,
        tags=("general", "chat"),
        min_ram_gb=8.0,
        recommended_ram_gb=16.0,
        min_vram_gb=6.0,
        recommended_vram_gb=8.0,
    ),
    CatalogModel(
        id="yi-34b",
        name="Yi 34B",
        ollama_tag="yi:34b",
        description="01.AI's larger bilingual model — meaningfully stronger reasoning than the 9B tier.",
        size_gb=19.0,
        tags=("general", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="vicuna-13b",
        name="Vicuna 13B",
        ollama_tag="vicuna:13b",
        description="Early, well-known instruction-tuned LLaMA derivative — kept for compatibility with existing workflows built around it.",
        size_gb=7.4,
        tags=("general", "chat"),
        min_ram_gb=12.0,
        recommended_ram_gb=16.0,
        min_vram_gb=8.0,
        recommended_vram_gb=10.0,
    ),
    CatalogModel(
        id="deepseek-coder-6.7b",
        name="DeepSeek-Coder 6.7B",
        ollama_tag="deepseek-coder:6.7b",
        description="The original (pre-V2) DeepSeek coding model — smaller and faster than DeepSeek-Coder-V2, still a capable coding assistant.",
        size_gb=3.8,
        tags=("coding", "small"),
        min_ram_gb=6.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="deepseek-coder-33b",
        name="DeepSeek-Coder 33B",
        ollama_tag="deepseek-coder:33b",
        description="The largest original-series DeepSeek-Coder tier — strong quality before the V2 architecture existed.",
        size_gb=18.0,
        tags=("coding", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
    CatalogModel(
        id="llama2-7b",
        name="Llama 2 7B",
        ollama_tag="llama2:7b",
        description="Meta's previous-generation Llama — kept for compatibility; Llama 3.1/3.2 supersede it in quality at similar size.",
        size_gb=3.8,
        tags=("general", "chat"),
        min_ram_gb=6.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="llama2-13b",
        name="Llama 2 13B",
        ollama_tag="llama2:13b",
        description="Mid-size previous-generation Llama — superseded in quality by current-generation models of similar size.",
        size_gb=7.4,
        tags=("general", "chat"),
        min_ram_gb=12.0,
        recommended_ram_gb=16.0,
        min_vram_gb=8.0,
        recommended_vram_gb=10.0,
    ),
    CatalogModel(
        id="sqlcoder-7b",
        name="SQLCoder 7B",
        ollama_tag="sqlcoder:7b",
        description="Specialist model for natural-language-to-SQL generation — narrower purpose, strong at that one task.",
        size_gb=4.1,
        tags=("coding", "small"),
        min_ram_gb=6.0,
        recommended_ram_gb=8.0,
    ),
    CatalogModel(
        id="sqlcoder-15b",
        name="SQLCoder 15B",
        ollama_tag="sqlcoder:15b",
        description="Larger SQL-specialist model — stronger accuracy on complex queries than the 7B tier.",
        size_gb=9.0,
        tags=("coding", "large"),
        min_ram_gb=16.0,
        recommended_ram_gb=24.0,
        min_vram_gb=10.0,
        recommended_vram_gb=16.0,
    ),
    CatalogModel(
        id="command-r-35b",
        name="Command R 35B",
        ollama_tag="command-r:35b",
        description="Cohere's retrieval-augmented-generation-focused model — built for tool use and long-context grounding.",
        size_gb=20.0,
        tags=("general", "large"),
        min_ram_gb=24.0,
        recommended_ram_gb=32.0,
        min_vram_gb=16.0,
        recommended_vram_gb=24.0,
    ),
)


@dataclass(frozen=True)
class ModelListing:
    model: CatalogModel
    fit: str
    fit_reason: str
    installed: bool
    hidden: bool = False


def _fit_reason(model: CatalogModel, profile: HardwareProfile, fit: str) -> str:
    """Human-readable explanation shown in the UI's hoverable badge —
    distinguishes a hardware ceiling (total capacity) from current load
    (headroom eaten by other running apps), per TODO.md's 'never overclaim
    performance' principle."""
    needs_gpu = model.recommended_vram_gb > 0 or model.min_vram_gb > 0

    if fit == "not_recommended":
        return (
            f"Requires at least {model.min_ram_gb:.0f}GB RAM; this machine has "
            f"{profile.total_ram_gb:.1f}GB total — not enough even when idle."
        )

    if fit == "preferred":
        if needs_gpu:
            return (
                f"Meets recommended {model.recommended_ram_gb:.0f}GB RAM / "
                f"{model.recommended_vram_gb:.0f}GB VRAM — should run at full speed."
            )
        return f"Meets recommended {model.recommended_ram_gb:.0f}GB RAM — should run at full speed."

    # will_run_slower
    if needs_gpu and profile.available_vram_gb is None:
        return (
            f"Requires {model.recommended_vram_gb:.0f}GB VRAM for GPU speed; "
            f"no GPU detected — will run on CPU, noticeably slower."
        )
    if needs_gpu and profile.available_vram_gb is not None and profile.available_vram_gb < model.min_vram_gb:
        return (
            f"Requires {model.min_vram_gb:.0f}GB free VRAM; your GPU has "
            f"{profile.available_vram_gb:.1f}GB free right now — will run on CPU, slower."
        )
    if profile.available_ram_gb < model.min_ram_gb:
        return (
            f"Needs ~{model.min_ram_gb:.0f}GB RAM; this machine has "
            f"{profile.total_ram_gb:.1f}GB total but only {profile.available_ram_gb:.1f}GB free "
            f"right now — close some apps for full speed."
        )
    return (
        f"Requires {model.min_ram_gb:.0f}GB RAM (recommended "
        f"{model.recommended_ram_gb:.0f}GB); you have {profile.available_ram_gb:.1f}GB "
        f"free of {profile.total_ram_gb:.1f}GB — will run, but slower than recommended."
    )


def _synthesize_uncataloged_listing(ollama_tag: str) -> ModelListing:
    """Builds a ModelListing for a model the user already has pulled via
    Ollama but that isn't in Catalase's curated CATALOG. Fit can't be
    computed (no known min/recommended RAM/VRAM for an arbitrary tag), so
    this is surfaced as 'unknown' rather than silently hiding a model the
    user already has installed and is presumably already running fine —
    hiding it would be strictly worse than an honest 'unknown' badge."""
    display_name = ollama_tag.split(":")[0].replace("-", " ").replace("_", " ").title()
    if ":" in ollama_tag:
        display_name += f" ({ollama_tag.split(':', 1)[1]})"
    return ModelListing(
        model=CatalogModel(
            id=f"installed:{ollama_tag}",
            name=display_name,
            ollama_tag=ollama_tag,
            description="Already installed locally via Ollama — not yet in Catalase's curated catalog.",
            size_gb=0.0,
            tags=("installed", "uncataloged"),
            min_ram_gb=0.0,
            recommended_ram_gb=0.0,
        ),
        fit="unknown",
        fit_reason="Installed locally — hardware fit isn't tracked for models outside Catalase's curated catalog.",
        installed=True,
    )


CUSTOM_CATALOG_PATH = Path.home() / ".catalase" / "custom_catalog.json"


def load_custom_catalog() -> dict:
    """Returns {'custom_entries': [...], 'hidden_ids': [...]}, defaulting
    both to [] on any read/parse failure -- same 'never raise, degrade to
    empty' convention as model_discovery.py's load_cache()."""
    try:
        raw = json.loads(CUSTOM_CATALOG_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return {"custom_entries": [], "hidden_ids": []}
    return {
        "custom_entries": raw.get("custom_entries", []),
        "hidden_ids": raw.get("hidden_ids", []),
    }


def save_custom_catalog(data: dict) -> None:
    CUSTOM_CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CUSTOM_CATALOG_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")


def _custom_models() -> list[CatalogModel]:
    """Builds real CatalogModel instances from the stored custom-entry
    dicts at call time (CatalogModel is frozen, so these aren't stored as
    dataclass instances directly -- same shape model_discovery.py's own
    save_cache()/load_cache() pair already uses for the same reason).
    Every hardware-fit field defaults to unknown/0.0 since a user-typed
    Ollama tag carries no vetted RAM/VRAM requirements; verified=False
    since the user self-declared it with no vetting at all."""
    models = []
    for entry in load_custom_catalog()["custom_entries"]:
        models.append(
            CatalogModel(
                id=entry["id"],
                name=entry.get("name") or entry["ollama_tag"],
                ollama_tag=entry["ollama_tag"],
                description=entry.get("description") or "",
                size_gb=0.0,
                tags=("custom",),
                min_ram_gb=0.0,
                recommended_ram_gb=0.0,
                source="custom",
                verified=False,
            )
        )
    return models


def find_model_by_id(
    model_id: str, *, installed_tags: set[str] | None = None, profile: HardwareProfile | None = None
) -> CatalogModel | None:
    """Looks up a model id against list_models()'s FULL merged view
    (curated + discovered + custom), not just the raw CATALOG tuple.

    Required fix for a real bug found 2026-09-26: main.py's install route
    previously scanned MARKETPLACE_CATALOG (the raw curated tuple) only, so
    a discovered (HuggingFace) or custom entry could never actually be
    installed -- clicking Install on a non-curated marketplace row 404'd
    with 'Unknown marketplace model id' even though the row was visibly
    listed as installable. This is the lookup main.py's install route must
    use instead."""
    for listing in list_models(installed_tags=installed_tags, profile=profile):
        if listing.model.id == model_id:
            return listing.model
    return None


def _discovered_models() -> list[CatalogModel]:
    """Reads the model_discovery.py cache (fresh HuggingFace-sourced
    entries, already deduplicated against CATALOG at refresh time) --
    imported lazily to avoid a circular import (model_discovery.py itself
    imports CatalogModel from this module). Never raises: an absent/stale
    cache just means no dynamically-discovered entries this call, exactly
    like a fresh install before the first refresh has ever run."""
    from model_discovery import load_cache

    cached = load_cache()
    return cached[0] if cached else []


def list_models(
    *, installed_tags: set[str] | None = None, profile: HardwareProfile | None = None, include_hidden: bool = False
) -> list[ModelListing]:
    """Builds the catalog response for GET /marketplace/models.

    profile is accepted as a parameter (rather than always calling
    detect_hardware() internally) so callers/tests can inject a fixed
    profile without mocking subprocess/psutil calls; main.py's real route
    calls detect_hardware() fresh on every request (see module docstring:
    headroom must be live, not cached).

    installed_tags may include tags for models the user pulled directly via
    `ollama pull` that aren't part of the curated CATALOG at all — those are
    appended as synthesized 'uncataloged' listings so nothing installed on
    the user's machine is ever hidden from the Marketplace view.

    Dynamically-discovered entries (model_discovery.py's HuggingFace fetch,
    cached to disk by the periodic refresh) are appended after CATALOG and
    the uncataloged-installed entries -- they're already deduplicated
    against CATALOG at refresh/cache time, so no second dedup pass is
    needed here; fit is 'unknown' for them since they carry no real
    RAM/VRAM requirements (HuggingFace's API doesn't expose that).

    include_hidden=True skips the hidden-ids filter entirely -- used by the
    Marketplace panel's "Show hidden (N)" toggle, which needs the full
    listing data (not just ids) to render an Unhide row for each one."""
    if profile is None:
        profile = detect_hardware()
    installed_tags = installed_tags or set()
    catalog_tags = {model.ollama_tag for model in CATALOG}

    listings = []
    for model in CATALOG:
        try:
            fit = classify_fit(
                profile,
                min_ram_gb=model.min_ram_gb,
                recommended_ram_gb=model.recommended_ram_gb,
                min_vram_gb=model.min_vram_gb,
                recommended_vram_gb=model.recommended_vram_gb,
            )
            reason = _fit_reason(model, profile, fit)
        except Exception:
            # Detection/classification must never take the whole catalog
            # down — degrade this one entry to "unknown" rather than 500.
            fit = "unknown"
            reason = "Could not determine fit for this system."
        listings.append(
            ModelListing(
                model=model,
                fit=fit,
                fit_reason=reason,
                installed=model.ollama_tag in installed_tags,
            )
        )

    for tag in sorted(installed_tags - catalog_tags):
        listings.append(_synthesize_uncataloged_listing(tag))

    for model in _discovered_models():
        listings.append(
            ModelListing(
                model=model,
                fit="unknown",
                fit_reason="Discovered from HuggingFace — hardware fit isn't tracked for models outside Catalase's curated catalog.",
                installed=False,
            )
        )

    for model in _custom_models():
        listings.append(
            ModelListing(
                model=model,
                fit="unknown",
                fit_reason="Custom entry — hardware fit isn't tracked for user-added models.",
                installed=model.ollama_tag in installed_tags,
            )
        )

    # Hiding applies regardless of source (curated/discovered/custom) --
    # recommended in the pre-ship review's UX-vs-feasibility pass: allowing
    # ANY entry to be hidden (not just non-curated ones) gives full declutter
    # power, mitigated by the renderer requiring a confirm before hiding.
    hidden = set(load_custom_catalog()["hidden_ids"])
    listings = [
        ModelListing(
            model=item.model, fit=item.fit, fit_reason=item.fit_reason, installed=item.installed, hidden=item.model.id in hidden
        )
        for item in listings
    ]
    if hidden and not include_hidden:
        listings = [listing for listing in listings if not listing.hidden]

    return listings


def _matches_recommended_quant(model: CatalogModel, recommended_quant: str) -> bool:
    """Best-effort match against the recommended quant tier (from
    llamacpp_client.recommended_quantization()) for a dynamically-discovered
    entry -- HuggingFace GGUF repos conventionally include the quant tag
    directly in their name/id (e.g. "...-Q4_K_M-GGUF"), so a simple
    case-insensitive substring check is honest and reliable here without
    needing to actually download/inspect the file. Curated entries don't
    need this (they're not quant-tier-specific listings)."""
    haystack = f"{model.id} {model.name}".upper()
    return recommended_quant.upper() in haystack


def listing_to_dict(listing: ModelListing, *, recommended_quant: str | None = None) -> dict:
    m = listing.model
    return {
        "id": m.id,
        "name": m.name,
        "ollama_tag": m.ollama_tag,
        "description": m.description,
        "size_gb": m.size_gb,
        "tags": list(m.tags),
        "fit": listing.fit,
        "fit_reason": listing.fit_reason,
        "installed": listing.installed,
        "source": m.source,
        "verified": m.verified,
        "hidden": listing.hidden,
        "recommended_quant_match": bool(recommended_quant and m.source != "curated" and _matches_recommended_quant(m, recommended_quant)),
    }
