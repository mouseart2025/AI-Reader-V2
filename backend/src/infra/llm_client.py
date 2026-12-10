"""Async LLM client with Ollama and OpenAI-compatible API support."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from collections.abc import AsyncIterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

import httpx

from src.infra.config import (
    OLLAMA_BASE_URL,
    OLLAMA_MODEL,
)

if TYPE_CHECKING:
    from src.infra.anthropic_client import AnthropicClient
    from src.infra.openai_client import OpenAICompatibleClient

logger = logging.getLogger(__name__)


# ── Usage attribution ───────────────────────────────
# Cost analysis (docs/analysis/analysis-cost-baseline-2026-10.md) showed output
# tokens are 58% of spend and the static prompt is ~52% of per-chapter input, but
# the per-chapter totals cannot say WHICH stage spent what. Call sites tag their
# work with `llm_stage(...)`; when AI_READER_LLM_USAGE_LOG points at a file, every
# call appends one JSONL row. Off by default: normal runs pay no I/O.

_USAGE_STAGE: ContextVar[str] = ContextVar("llm_usage_stage", default="other")


@contextmanager
def llm_stage(stage: str):
    """Tag the LLM calls made inside this block (contextvar — async-safe)."""
    token = _USAGE_STAGE.set(stage)
    try:
        yield
    finally:
        _USAGE_STAGE.reset(token)


def current_llm_stage() -> str:
    return _USAGE_STAGE.get()


def record_llm_usage(model: str, usage: LlmUsage) -> None:
    """Append one row per LLM call when AI_READER_LLM_USAGE_LOG is set.

    Never raises: usage logging must not break an analysis.
    """
    path = os.environ.get("AI_READER_LLM_USAGE_LOG", "").strip()
    if not path:
        return
    row = {
        "ts": datetime.now(UTC).isoformat(timespec="seconds"),
        "stage": current_llm_stage(),
        "model": model,
        "prompt_tokens": usage.prompt_tokens,
        "completion_tokens": usage.completion_tokens,
        "total_tokens": usage.total_tokens,
        "truncated": bool(usage.truncated),
        "cache_hit_tokens": usage.cache_hit_tokens,
        "cache_miss_tokens": usage.cache_miss_tokens,
    }
    try:
        out = Path(path).expanduser()
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except OSError as exc:  # disk full, permission, bad env value…
        logger.debug("LLM usage log write failed (%s): %s", path, exc)


@dataclass
class LlmUsage:
    """Token usage from an LLM call."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    # True when the model hit its output cap (finish_reason="length") and the
    # client had to repair/stub the JSON. This is an OUTPUT-truncation signal,
    # distinct from the INPUT truncation already tracked by
    # ExtractionMeta.is_truncated. Per-call (not per-client) so it is safe
    # under concurrency. Consumers MUST surface it — a repaired response is
    # syntactically valid but silently missing trailing fields.
    truncated: bool = False
    # 前缀缓存命中（DeepSeek 等提供 prompt_cache_hit_tokens / prompt_cache_miss_tokens）。
    # 静态前缀（系统提示 + schema + few-shot）每次请求都一样，命中后这部分按
    # cache 价计费；记录下来才能量化 L3（见 docs/analysis/analysis-cost-baseline）。
    cache_hit_tokens: int = 0
    cache_miss_tokens: int = 0


@dataclass
class ToolCall:
    """A single tool invocation requested by the model."""

    name: str
    arguments: dict = field(default_factory=dict)


# Global semaphore to serialize Ollama calls (single GPU processes one request at a time).
# Without this, concurrent novel analyses cause timeout cascades.
_llm_semaphore: asyncio.Semaphore | None = None


def _get_semaphore() -> asyncio.Semaphore:
    """Lazily create semaphore in the running event loop."""
    global _llm_semaphore
    if _llm_semaphore is None:
        _llm_semaphore = asyncio.Semaphore(1)
    return _llm_semaphore


class LLMError(Exception):
    """Base exception for LLM client errors."""


class LLMHTTPError(LLMError):
    """Upstream returned a non-2xx HTTP status.

    Carries the real status code (and a truncated body) so callers can pass
    them through instead of collapsing every failure — 400 parameter errors,
    429 rate limits, real 503s — into one generic status.
    """

    def __init__(self, message: str, *, status_code: int, body: str = "") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.body = body


class LLMTimeoutError(LLMError):
    """Raised when LLM request times out."""


class LLMParseError(LLMError):
    """Raised when JSON parsing of LLM response fails."""


class LLMContextOverflowError(LLMError):
    """Prompt exceeds the model's available context window (Ollama 400).

    Carries the token counts reported by Ollama when available so callers
    can shrink the input proportionally instead of guessing.
    """

    def __init__(
        self,
        message: str,
        prompt_tokens: int | None = None,
        ctx_size: int | None = None,
    ):
        super().__init__(message)
        self.prompt_tokens = prompt_tokens
        self.ctx_size = ctx_size


def _parse_context_overflow(status_code: int, body: str) -> LLMContextOverflowError | None:
    """Recognize Ollama's exceed_context_size_error and return a typed error.

    Ollama responds with HTTP 400 and a body like:
    {"error":"{\"error\":{\"code\":400,\"message\":\"request (16466 tokens)
    exceeds the available context size (16384 tokens), try increasing it\",
    \"type\":\"exceed_context_size_error\",\"n_prompt_tokens\":16466,
    \"n_ctx\":16384}}"}
    """
    if status_code != 400:
        return None
    if (
        "exceed_context_size_error" not in body
        and "exceeds the available context size" not in body
        # Newer Ollama builds answer an oversized prompt with a plain-text
        # sentence and no token counts at all (#33, reported by xiaobaozi233):
        #   "the prompt is longer than the context length currently available
        #    to the model; shorten the prompt, adjust the context length in
        #    settings, or use a model with a longer context length"
        # Without this branch the error fell through as a generic LLMError and
        # the chapter never reached the segment-and-merge path.
        and "the prompt is longer than the context length currently available" not in body
    ):
        return None
    prompt_tokens = ctx_size = None
    m = re.search(r'"n_prompt_tokens"\s*:\s*(\d+)', body)
    if m:
        prompt_tokens = int(m.group(1))
    m = re.search(r'"n_ctx"\s*:\s*(\d+)', body)
    if m:
        ctx_size = int(m.group(1))
    if prompt_tokens is None:
        m = re.search(r"request \((\d+) tokens\)", body)
        if m:
            prompt_tokens = int(m.group(1))
    if ctx_size is None:
        m = re.search(r"available context size \((\d+) tokens\)", body)
        if m:
            ctx_size = int(m.group(1))
    return LLMContextOverflowError(
        f"Ollama context overflow: {body[:300]}",
        prompt_tokens=prompt_tokens,
        ctx_size=ctx_size,
    )


def _strip_thinking(text: str) -> str:
    """Strip <think>...</think> blocks, including unclosed ones (truncated responses)."""
    # First strip closed <think>...</think> blocks
    result = re.sub(r"<think>[\s\S]*?</think>", "", text)
    # Then strip unclosed <think> blocks (response truncated before </think>)
    result = re.sub(r"<think>[\s\S]*$", "", result)
    return result


def _extract_json(text: str) -> dict:
    """Try to extract JSON from text that may contain markdown fences or extra text."""
    # Strip <think>...</think> blocks (reasoning/thinking mode output from some LLMs)
    cleaned = _strip_thinking(text)
    # Strip markdown code fences
    cleaned = re.sub(r"```(?:json)?\s*", "", cleaned)
    cleaned = cleaned.strip()
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        pass

    # Try to find JSON object {...} or array [{...}]
    for pattern in (r"\{[\s\S]*\}", r"\[[\s\S]*\]"):
        match = re.search(pattern, cleaned)
        if match:
            try:
                parsed = json.loads(match.group())
                # If LLM returned array, extract first dict element
                if isinstance(parsed, list):
                    dicts = [x for x in parsed if isinstance(x, dict)]
                    if dicts:
                        return dicts[0]
                return parsed
            except json.JSONDecodeError:
                continue

    # Try to repair truncated JSON (output hit max_tokens limit)
    # Find the last valid JSON object by progressively closing brackets
    if cleaned.startswith("{") or cleaned.startswith("["):
        repair_text = cleaned
        for attempt in range(10):
            # Count unclosed brackets and try to close them
            opens = repair_text.count("{") - repair_text.count("}")
            open_arr = repair_text.count("[") - repair_text.count("]")
            suffix = "]" * max(open_arr, 0) + "}" * max(opens, 0)
            if not suffix:
                break
            try:
                repaired = json.loads(repair_text + suffix)
                logger.warning("Repaired truncated JSON (added %d closing brackets, attempt %d)", len(suffix), attempt)
                if isinstance(repaired, list):
                    dicts = [x for x in repaired if isinstance(x, dict)]
                    if dicts:
                        return dicts[0]
                return repaired
            except json.JSONDecodeError:
                # Remove trailing partial value and retry
                repair_text = repair_text.rsplit(",", 1)[0] if "," in repair_text else repair_text[:-1]
                continue

        # Last resort: find the largest parseable JSON object substring
        # Scan for balanced { ... } blocks from the start
        brace_depth = 0
        last_valid_end = -1
        for i, c in enumerate(cleaned):
            if c == "{":
                brace_depth += 1
            elif c == "}":
                brace_depth -= 1
                if brace_depth == 0:
                    last_valid_end = i + 1
                    break  # Found first complete top-level object
        if last_valid_end > 0:
            try:
                result = json.loads(cleaned[:last_valid_end])
                logger.warning("Extracted first complete JSON object (%d chars)", last_valid_end)
                if isinstance(result, list):
                    dicts = [x for x in result if isinstance(x, dict)]
                    if dicts:
                        return dicts[0]
                return result
            except json.JSONDecodeError:
                pass

    # Show cleaned text in error (not raw <think> output which is useless noise)
    raise LLMParseError(f"Failed to extract JSON from LLM response: {cleaned[:200]}...")


class LLMClient:
    """Async client for Ollama API with structured output support."""

    def __init__(
        self,
        base_url: str = OLLAMA_BASE_URL,
        model: str = OLLAMA_MODEL,
    ):
        self.base_url = base_url.rstrip("/")
        self.model = model

    async def generate(
        self,
        system: str,
        prompt: str,
        format: dict | None = None,
        temperature: float = 0.1,
        max_tokens: int = 4096,
        timeout: int = 120,
        num_ctx: int | None = None,
    ) -> tuple[str | dict, LlmUsage]:
        """Call Ollama chat API. Returns (content, usage) tuple.

        Content is dict when format is given, str otherwise.
        """
        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": prompt},
        ]
        options: dict = {
            "temperature": temperature,
            "num_predict": max_tokens,
        }
        # Allow caller to override context window (default 4096 is too small for
        # long chapters + system prompt + schema in structured output mode)
        if num_ctx is not None:
            options["num_ctx"] = num_ctx
        payload: dict = {
            "model": self.model,
            "messages": messages,
            "stream": False,
            "think": False,  # Disable thinking mode (qwen3) to get content directly
            "options": options,
        }
        if format is not None:
            payload["format"] = format

        sem = _get_semaphore()
        async with sem:
            logger.debug("LLM semaphore acquired for generate()")
            try:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(timeout, connect=10.0)
                ) as client:
                    resp = await client.post(
                        f"{self.base_url}/api/chat",
                        json=payload,
                    )
                    resp.raise_for_status()
            except httpx.TimeoutException as exc:
                raise LLMTimeoutError(
                    f"Ollama request timed out after {timeout}s"
                ) from exc
            except httpx.HTTPStatusError as exc:
                overflow = _parse_context_overflow(
                    exc.response.status_code, exc.response.text,
                )
                if overflow is not None:
                    raise overflow from exc
                raise LLMError(
                    f"Ollama HTTP error {exc.response.status_code}: {exc.response.text[:300]}"
                ) from exc

        data = resp.json()
        content: str = data.get("message", {}).get("content", "")
        if not content:
            raise LLMError("Empty response from Ollama")

        # Parse token usage from Ollama response
        prompt_tokens = data.get("prompt_eval_count", 0)
        completion_tokens = data.get("eval_count", 0)
        usage = LlmUsage(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        )

        if format is not None:
            # Strip thinking blocks before parsing (qwen3 may emit <think> despite think:false)
            content = _strip_thinking(content).strip()
            try:
                return json.loads(content), usage
            except json.JSONDecodeError:
                return _extract_json(content), usage

        return content, usage

    async def generate_stream(
        self,
        system: str,
        prompt: str,
        timeout: int = 180,
    ) -> AsyncIterator[str]:
        """Stream tokens from Ollama chat API.

        NOTE: This method does NOT acquire the LLM semaphore. Chat/QA streaming
        must remain responsive even when analysis is running. Ollama handles
        concurrent request queueing internally — the chat request will wait in
        Ollama's queue until the current analysis chunk finishes, then stream
        immediately. This avoids indefinite Python-level blocking.
        """
        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": prompt},
        ]
        payload = {
            "model": self.model,
            "messages": messages,
            "stream": True,
            "think": False,  # Disable thinking mode (qwen3) for streaming
        }

        logger.debug("generate_stream() sending request (no semaphore)")
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout, connect=10.0)
        ) as client, client.stream(
            "POST",
            f"{self.base_url}/api/chat",
            json=payload,
        ) as resp:
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line:
                    continue
                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    continue
                token = chunk.get("message", {}).get("content", "")
                if token:
                    yield token
                if chunk.get("done"):
                    break

    async def generate_with_tools(
        self,
        messages: list[dict],
        tools: list[dict],
    ) -> tuple[str | None, list[ToolCall]]:
        """Ollama does not support agent tool calling here — weak local models
        produce unreliable tool calls, so agent QA falls back to the RAG
        pipeline (agent_qa_service catches NotImplementedError)."""
        raise NotImplementedError("Ollama provider does not support tool calling")


# Module-level singleton
_client: LLMClient | OpenAICompatibleClient | AnthropicClient | None = None


def get_llm_client() -> LLMClient | OpenAICompatibleClient | AnthropicClient:
    """Return module-level singleton LLM client based on LLM_PROVIDER config.

    Always reads config.* dynamically — never uses module-level imports of
    LLM_PROVIDER / LLM_API_KEY / etc., which are frozen snapshots from import
    time and do NOT reflect runtime hot-switches via update_cloud_config().
    """
    global _client
    if _client is None:
        from src.infra import config as _cfg  # dynamic read every time
        if _cfg.LLM_PROVIDER == "openai":
            if not _cfg.LLM_API_KEY:
                raise ValueError("LLM_API_KEY is required when LLM_PROVIDER=openai")
            if not _cfg.LLM_BASE_URL:
                raise ValueError("LLM_BASE_URL is required when LLM_PROVIDER=openai")
            if _cfg.LLM_PROVIDER_FORMAT == "anthropic":
                from src.infra.anthropic_client import AnthropicClient
                _client = AnthropicClient(
                    base_url=_cfg.LLM_BASE_URL,
                    api_key=_cfg.LLM_API_KEY,
                    model=_cfg.LLM_MODEL or "claude-sonnet-4-6",
                )
            else:
                from src.infra.openai_client import OpenAICompatibleClient
                _client = OpenAICompatibleClient(
                    base_url=_cfg.LLM_BASE_URL,
                    api_key=_cfg.LLM_API_KEY,
                    model=_cfg.LLM_MODEL or "gpt-4o",
                )
        else:
            _client = LLMClient(
                base_url=_cfg.OLLAMA_BASE_URL,
                model=_cfg.OLLAMA_MODEL,
            )
    return _client
