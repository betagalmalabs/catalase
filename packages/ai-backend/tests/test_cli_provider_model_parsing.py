"""Covers main.py's _parse_cli_provider_model() -- the generalized version
of _parse_claude_code_cli_model's ':' split, added so a per-model CLI
provider (opencode-cli today) can dispatch a compound
'<provider-id>:<model-id>' selector id through the same shared parse
instead of a second bespoke branch. Real (non-mocked) unit test: this is
pure string logic against the real CLI_CODING_PLAN_MODEL_IDS set computed
at module import time, not something worth mocking.
"""
from __future__ import annotations

import main


def test_bare_provider_id_with_no_model_chosen():
    provider_id, model = main._parse_cli_provider_model("github-copilot-cli")
    assert provider_id == "github-copilot-cli"
    assert model is None


def test_compound_id_splits_provider_and_model():
    provider_id, model = main._parse_cli_provider_model("opencode-cli:openai/gpt-4o")
    assert provider_id == "opencode-cli"
    assert model == "openai/gpt-4o"


def test_only_the_first_colon_is_used_as_the_split_point():
    # opencode's own model ids are 'provider/model' shaped, never containing
    # a ':' themselves today, but the split must still be first-colon-only
    # so it would round-trip correctly if that ever changed.
    provider_id, model = main._parse_cli_provider_model("opencode-cli:foo:bar")
    assert provider_id == "opencode-cli"
    assert model == "foo:bar"


def test_unknown_id_returns_none_none():
    provider_id, model = main._parse_cli_provider_model("not-a-real-provider")
    assert provider_id is None
    assert model is None


def test_unknown_id_with_a_colon_still_returns_none_none():
    provider_id, model = main._parse_cli_provider_model("not-a-real-provider:some-model")
    assert provider_id is None
    assert model is None


def test_claude_code_cli_is_excluded_since_it_has_its_own_dedicated_parser():
    # CLI_CODING_PLAN_MODEL_IDS deliberately omits claude-code-cli (see
    # main.py's own comment where it's built) -- _parse_claude_code_cli_model
    # already owns that id's parsing, so the generalized parser must not
    # also claim it.
    provider_id, model = main._parse_cli_provider_model("claude-code-cli:sonnet")
    assert provider_id is None
    assert model is None
