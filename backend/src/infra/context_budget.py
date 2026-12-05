"""Token budget auto-scaling based on model context window size.

Detects the model's context window at startup and after model switches,
then computes all LLM budget parameters via linear interpolation:
  8K context  -> conservative (current "local" values)
  128K context -> generous (current "cloud" values)
  In between  -> linear interpolation
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import httpx

logger = logging.getLogger(__name__)

# Interpolation anchors
_CTX_MIN = 8192      # 8K  -> min values
_CTX_MAX = 131072    # 128K -> max values

# Cloud default when the model's window is unknown (or larger than _CTX_MAX,
# where it would make no difference anyway).
_CLOUD_CTX_DEFAULT = _CTX_MAX

# Practical cap for local Ollama models.  Many models (qwen3:4b/8b) report
# huge theoretical context windows (262K) that cause KV cache bloat and
# generation timeouts on consumer hardware.  16K keeps KV cache small enough
# for 4B models on 8-16GB machines (~10 tok/s) while still fitting system
# prompt + ~8K chapter + dictionary + schema.
_OLLAMA_CTX_CAP = 16384


def _scale(ctx: int, min_val: int, max_val: int) -> int:
    """8K -> min_val, 128K -> max_val, linear interpolation, clamped."""
    t = max(0.0, min(1.0, (ctx - _CTX_MIN) / (_CTX_MAX - _CTX_MIN)))
    return int(min_val + t * (max_val - min_val))


@dataclass(frozen=True)
class TokenBudget:
    """All LLM budget parameters derived from context_window size."""

    context_window: int

    # chapter_fact_extractor.py
    max_chapter_len: int
    retry_len: int
    segment_enabled: bool
    extraction_num_ctx: int

    # context_summary_builder.py
    context_max_chars: int
    char_limit: int
    rel_limit: int
    loc_limit: int
    item_limit: int
    max_hierarchy_chains: int
    world_summary_chars: int

    # scene_llm_extractor.py
    scene_max_chapter_len: int

    # world_structure_agent.py
    ws_max_tokens: int
    ws_timeout: int

    # location_hierarchy_reviewer.py
    hierarchy_timeout: int


def compute_budget(context_window: int, *, manual_ollama_window: bool = False) -> TokenBudget:
    """Pure function: compute all budget parameters from context_window."""
    ctx = context_window

    return TokenBudget(
        context_window=ctx,
        # chapter_fact_extractor
        max_chapter_len=_scale(ctx, 8000, 50000),
        retry_len=_scale(ctx, 6000, 30000),
        segment_enabled=ctx >= 32768,
        extraction_num_ctx=ctx if manual_ollama_window else min(ctx, _scale(ctx, 16384, 32768)),
        # context_summary_builder
        context_max_chars=_scale(ctx, 6000, 18000),
        char_limit=_scale(ctx, 30, 60),
        rel_limit=_scale(ctx, 20, 40),
        loc_limit=_scale(ctx, 30, 80),
        item_limit=_scale(ctx, 15, 30),
        max_hierarchy_chains=_scale(ctx, 10, 15),
        world_summary_chars=_scale(ctx, 800, 1500),
        # scene_llm_extractor
        scene_max_chapter_len=_scale(ctx, 8000, 50000),
        # world_structure_agent
        ws_max_tokens=_scale(ctx, 4096, 8192),
        ws_timeout=_scale(ctx, 120, 180),
        # location_hierarchy_reviewer
        hierarchy_timeout=_scale(ctx, 90, 120),
    )


def get_budget() -> TokenBudget:
    """Read config.CONTEXT_WINDOW_SIZE and return current budget."""
    from src.infra import config

    return compute_budget(
        config.CONTEXT_WINDOW_SIZE,
        manual_ollama_window=config.LLM_PROVIDER == "ollama" and config.OLLAMA_CONTEXT_LIMIT is not None,
    )


async def detect_context_window_ollama(base_url: str, model: str) -> int | None:
    """POST /api/show -> parse model_info.*.context_length.

    Returns context window size in tokens, or None on failure.
    """
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            resp = await client.post(
                f"{base_url}/api/show",
                json={"name": model},
            )
            if resp.status_code != 200:
                return None

            data = resp.json()

            # Primary: model_info.*.context_length
            model_info = data.get("model_info", {})
            for key, value in model_info.items():
                if key.endswith(".context_length") and isinstance(value, (int, float)):
                    return int(value)

            # Fallback: parse "parameters" string for num_ctx line
            params_str = data.get("parameters", "")
            if params_str:
                for line in params_str.splitlines():
                    line = line.strip()
                    if line.startswith("num_ctx"):
                        parts = line.split()
                        if len(parts) >= 2:
                            return int(parts[-1])

    except Exception as e:
        logger.debug("Failed to detect Ollama context window: %s", e)

    return None


async def detect_and_update_context_window() -> int:
    """Detect context window and update config.CONTEXT_WINDOW_SIZE.

    Detection order:
    1. Cloud mode -> 131072 (128K default)
    2. Ollama -> POST /api/show, capped at the selected limit (16K by default)
    3. Failure -> 8192 (conservative fallback)

    Ollama models (e.g. qwen3:4b) may report very large theoretical context
    windows (262K) that are impractical for local inference.  Allocating a
    huge KV cache dramatically slows generation and causes timeouts.  We cap
    the detected value to the selected limit so that budget parameters stay
    practical for local hardware.
    """
    from src.infra import config

    ctx: int | None = None

    if config.LLM_PROVIDER == "openai" and config.LLM_PROVIDER_FORMAT == "anthropic":
        ctx = 200000
        logger.info(
            "Context window: %d (Anthropic/Claude, model=%s)",
            ctx, config.get_model_name(),
        )
    elif config.LLM_PROVIDER == "openai":
        from src.infra.model_catalog import resolve_capability

        declared = resolve_capability(config.get_model_name()).context_window
        # Only a *smaller* declared window changes behaviour: compute_budget()
        # clamps at 128K, so 1M and 128K produce identical budgets. A smaller
        # one matters because it stops us from feeding a 50K-char chapter to a
        # short-context model.
        ctx = declared if 0 < declared < _CLOUD_CTX_DEFAULT else _CLOUD_CTX_DEFAULT
        logger.info(
            "Context window: %d (cloud mode, model=%s%s)",
            ctx,
            config.get_model_name(),
            f", declared {declared}" if declared else "",
        )
    else:
        model = config.OLLAMA_MODEL
        raw_ctx = await detect_context_window_ollama(config.OLLAMA_BASE_URL, model)
        if config.LLM_PROVIDER != "ollama" or model != config.OLLAMA_MODEL:
            return config.CONTEXT_WINDOW_SIZE
        limit = config.OLLAMA_CONTEXT_LIMIT or _OLLAMA_CTX_CAP
        if raw_ctx is not None:
            ctx = min(raw_ctx, limit)
            if raw_ctx > limit:
                logger.info(
                    "Context window for %s: reported %d, capped to %d for local inference",
                    config.OLLAMA_MODEL, raw_ctx, ctx,
                )
            else:
                logger.info(
                    "Context window detected: %d for model %s",
                    ctx, config.OLLAMA_MODEL,
                )
        else:
            ctx = min(8192, limit)
            logger.warning(
                "Context window detection failed for %s, using fallback %d",
                config.OLLAMA_MODEL, ctx,
            )

    config.update_context_window(ctx)
    return ctx
