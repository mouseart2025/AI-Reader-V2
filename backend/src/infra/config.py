import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

DATA_DIR = Path(os.environ.get("AI_READER_DATA_DIR", Path.home() / ".ai-reader-v2"))
DB_PATH = DATA_DIR / "data.db"
CHROMA_DIR = DATA_DIR / "chroma"
GEONAMES_DIR = DATA_DIR / "geonames"

OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "qwen3:8b")
EMBEDDING_MODEL = os.environ.get("EMBEDDING_MODEL", "BAAI/bge-base-zh-v1.5")

# Embedding provider (issue #20):
#   "local"   — sentence_transformers(BGE) with built-in ONNX fallback (default)
#   "openai"  — OpenAI-compatible /embeddings endpoint (custom channel)
#   "ollama"  — local/remote Ollama /api/embeddings
EMBEDDING_PROVIDER = os.environ.get("EMBEDDING_PROVIDER", "local")
EMBEDDING_BASE_URL = os.environ.get("EMBEDDING_BASE_URL", "")
EMBEDDING_API_KEY = os.environ.get("EMBEDDING_API_KEY", "")
EMBEDDING_CLOUD_MODEL = os.environ.get("EMBEDDING_CLOUD_MODEL", "text-embedding-3-small")
EMBEDDING_DIMENSIONS = int(os.environ.get("EMBEDDING_DIMENSIONS", "0") or "0")

# LLM Provider: "ollama" (default, local) or "openai" (cloud, OpenAI-compatible)
LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "ollama")

# Cloud LLM settings (used when LLM_PROVIDER="openai")
LLM_API_KEY = os.environ.get("LLM_API_KEY", "")
LLM_BASE_URL = os.environ.get("LLM_BASE_URL", "")
LLM_MODEL = os.environ.get("LLM_MODEL", "")
LLM_MAX_TOKENS = int(os.environ.get("LLM_MAX_TOKENS", "16384"))

# 性能测试（settings.py 的 /model-benchmark）走云端时的超时秒数。
# 默认 120 —— 这是全项目最紧的一条云端超时：benchmark 用完整 extraction
# schema + few-shot 示例 + 一整章正文，是单次请求体量最大的一条，最容易撞上
# 中转站网关的上限（issue #37）。
# 注意：真实拆书路径不受它影响 —— recall/预扫描是 600s、vote/场景/梗概是
# 300s、世界结构分层是 180-500s、问答 180s，各自按任务调优过，不要动。
# 非法值回落默认而不是抛异常：桌面端 sidecar 起不来比超时偏紧严重得多。
try:
    LLM_CLOUD_TIMEOUT = int(os.environ.get("LLM_CLOUD_TIMEOUT", "") or 120)
except ValueError:
    LLM_CLOUD_TIMEOUT = 120
# 裁剪到 [30, 3600]：过小会让正常请求全部超时，过大只是让失败来得更晚。
LLM_CLOUD_TIMEOUT = min(max(LLM_CLOUD_TIMEOUT, 30), 3600)

# API protocol format for cloud providers: "openai" (default) | "anthropic"
# Separate from LLM_PROVIDER so users can use Anthropic-compatible proxies
LLM_PROVIDER_FORMAT: str = "openai"

# QA mode: "rag" (default, fixed retrieval pipeline) | "agent" (tool-use loop,
# requires a cloud provider with tool calling; Ollama always falls back to rag)
QA_MODE: str = os.environ.get("QA_MODE", "rag")

# Sidecar API 访问令牌（V-01 修复）：Tauri 宿主每次启动 sidecar 时随机生成，
# 经 AI_READER_SIDECAR_TOKEN 环境变量传入。为空 = 不启用鉴权（web 直跑/开发模式）。
SIDECAR_TOKEN: str = os.environ.get("AI_READER_SIDECAR_TOKEN", "")

# Preserve .env initial values as fallback for mode switching
_ENV_LLM_API_KEY = LLM_API_KEY
_ENV_LLM_BASE_URL = LLM_BASE_URL
_ENV_LLM_MODEL = LLM_MODEL
_ENV_EMBEDDING_API_KEY = EMBEDDING_API_KEY


# VoT (Visualization-of-Thought) spatial reasoning guide injection.
# When True, a spatial reasoning guide is injected into the extraction prompt
# to improve spatial relationship extraction quality.
VOT_SPATIAL_ENABLED: bool = True

# LLM quality review for aggregated entity profiles (Phase 2).
# When True, a single LLM call reviews top entities after aggregation.
LLM_QUALITY_REVIEW: bool = False

# Relation dimension schema v1 (FR-1.2/FR-1.3; docs/analysis/relation-dimension-schema-v1.md).
# When False, the dimension guide is not injected into the extraction prompt and
# dimension sanitization/voting is skipped — prompt and parsing behave exactly
# as before the dimension upgrade (NFR-3).
RELATION_DIMENSIONS_ENABLED: bool = os.environ.get(
    "RELATION_DIMENSIONS_ENABLED", "true"
).strip().lower() not in ("0", "false", "no", "off")

# Self-consistency sample count for rel_subtype voting (FR-1.3). The main
# extraction pass counts as the first sample, so N=3 (default) adds 2
# lightweight dimension-only calls per chapter. 1 disables voting.
RELATION_SUBTYPE_VOTE_SAMPLES: int = int(os.environ.get("RELATION_SUBTYPE_VOTE_SAMPLES", "3"))

# Citation-grounded 抽取 (Epic 3, FR-3.1)。默认开;关闭后抽取 prompt 不注入
# 证据锚定指引、few-shot 示例不带事件 evidence、解析后不做证据清洗,
# 行为与 v0.73 完全一致 (NFR-3)。
EVIDENCE_GROUNDING_ENABLED: bool = os.environ.get(
    "EVIDENCE_GROUNDING_ENABLED", "true"
).strip().lower() not in ("0", "false", "no", "off")

# LLM 增量实体消解 (Epic 2, FR-2.1–2.4)。默认开;关闭后聚合期不做
# embedding blocking + LLM 聚类判定,行为与 v0.73 完全一致 (NFR-3)。
ENTITY_RESOLUTION_ENABLED: bool = os.environ.get(
    "ENTITY_RESOLUTION_ENABLED", "true"
).strip().lower() not in ("0", "false", "no", "off")

# 两遍制 recall pass (Epic 4, FR-4.1)。默认开;首遍抽取后对每章再跑一次
# "查漏"调用(只补漏),补漏记录标记 source="recall_pass"。关闭后单遍行为
# 与 v0.73 完全一致 (NFR-3);单章 LLM 调用 ≤2 倍 (NFR-2)。
RECALL_PASS_ENABLED: bool = os.environ.get(
    "RECALL_PASS_ENABLED", "true"
).strip().lower() not in ("0", "false", "no", "off")

# 自适应 recall 触发阈值 (成本优化): 仅当首遍产出稀薄时才发起查漏调用 ——
# spatial_relationships 与 events 均为空,或两者总数低于该阈值。
# 设为 0 时仅"双空"触发;RECALL_PASS_ENABLED=false 时永不触发(总开关)。
RECALL_PASS_MIN_SIGNALS: int = int(os.environ.get("RECALL_PASS_MIN_SIGNALS", "2"))

# 幻觉人物 LLM 判定层 (Epic 4, FR-4.2)。默认开;在 FactValidator 规则层之后、
# 落库之前,对规则层抓不住的疑似幻觉人物(原文中找不到的名字)做 LLM 判定,
# 高置信幻觉剔除、低置信降级为存疑,决策落 JSONL 审计日志 (NFR-5)。
# 关闭后不做判定,行为与 v0.73 完全一致 (NFR-3)。
HALLUCINATION_REVIEW_ENABLED: bool = os.environ.get(
    "HALLUCINATION_REVIEW_ENABLED", "true"
).strip().lower() not in ("0", "false", "no", "off")

# Candidate blocking: 余弦相似度阈值 + top-k 近邻成簇,簇外不做 LLM 判定 (FR-2.1)。
ER_SIMILARITY_THRESHOLD: float = float(os.environ.get("ER_SIMILARITY_THRESHOLD", "0.75"))
ER_TOP_K: int = int(os.environ.get("ER_TOP_K", "5"))
# 单簇最大成员数 — 超出则按相似度截断,保证 LLM 调用量与人物数近似线性 (NFR-2)。
ER_MAX_CLUSTER_SIZE: int = int(os.environ.get("ER_MAX_CLUSTER_SIZE", "12"))

# Context window size (tokens). Auto-detected at startup; 8192 = conservative default.
CONTEXT_WINDOW_SIZE: int = 8192


def get_scene_merge_enabled() -> bool:
    """场景抽取并入主抽取 (issue #78): 单段云端章一次 LLM 调用同时产出
    facts + scenes,省掉 scene_llm_extractor 单独重发整章原文的一次调用。

    默认: 云端 (LLM_PROVIDER=openai) 开,本地 Ollama 关 (16K num_ctx 下
    scenes 输出撞顶风险高)。SCENE_MERGE_ENABLED 显式设置时以 env 为准。
    用函数而非模块常量: LLM_PROVIDER 运行时热切换 (update_cloud_config)。
    """
    env = os.environ.get("SCENE_MERGE_ENABLED", "").strip().lower()
    if env in ("1", "true", "yes", "on"):
        return True
    if env in ("0", "false", "no", "off"):
        return False
    return LLM_PROVIDER == "openai"


def get_analysis_concurrency() -> int:
    """窗口化并发抽取的 worker 数 (issue #61)。

    ANALYSIS_CONCURRENCY 环境变量,默认 1 = 逐章串行(与旧版逐字节行为一致)。
    仅云端 provider (LLM_PROVIDER=openai) 生效;本地 Ollama 全局信号量=1,
    并发无意义,强制返回 1。上限 3:不超过云端全局 LLM 信号量
    (openai_client.py / anthropic_client.py 共享)。
    """
    try:
        k = int(os.environ.get("ANALYSIS_CONCURRENCY", "1"))
    except ValueError:
        k = 1
    if LLM_PROVIDER != "openai":
        return 1
    return max(1, min(k, 3))


def update_context_window(size: int) -> None:
    """Update CONTEXT_WINDOW_SIZE at runtime (called after detection)."""
    global CONTEXT_WINDOW_SIZE
    CONTEXT_WINDOW_SIZE = size


def get_model_name() -> str:
    """Return the active model name based on current provider."""
    if LLM_PROVIDER == "openai":
        return LLM_MODEL or "unknown"
    return OLLAMA_MODEL


def update_cloud_config(
    provider: str,
    api_key: str,
    base_url: str,
    model: str,
) -> None:
    """Hot-update cloud LLM config at runtime (no restart needed).

    Falls back to .env initial values when DB-provided values are empty.
    """
    global LLM_PROVIDER, LLM_API_KEY, LLM_BASE_URL, LLM_MODEL, LLM_PROVIDER_FORMAT

    LLM_PROVIDER = provider
    LLM_API_KEY = api_key or _ENV_LLM_API_KEY
    LLM_BASE_URL = base_url or _ENV_LLM_BASE_URL
    LLM_MODEL = model or _ENV_LLM_MODEL
    # Detect API format from provider id or base_url
    from src.infra.endpoint_url import is_anthropic_endpoint

    LLM_PROVIDER_FORMAT = (
        "anthropic" if is_anthropic_endpoint(provider, base_url) else "openai"
    )

    _reset_llm_client()


def switch_to_ollama(model: str = "qwen3:8b") -> None:
    """Hot-switch back to local Ollama mode."""
    global LLM_PROVIDER, OLLAMA_MODEL, LLM_PROVIDER_FORMAT

    LLM_PROVIDER = "ollama"
    OLLAMA_MODEL = model
    LLM_PROVIDER_FORMAT = "openai"

    _reset_llm_client()


def _reset_llm_client() -> None:
    """Reset cached LLM client and notify AnalysisService singleton."""
    from src.infra import llm_client

    llm_client._client = None

    # Also refresh the AnalysisService singleton so new tasks use the new client
    from src.services.analysis_service import refresh_service_clients

    refresh_service_clients()


def update_max_tokens(max_tokens: int) -> None:
    """Update LLM_MAX_TOKENS at runtime."""
    global LLM_MAX_TOKENS

    LLM_MAX_TOKENS = max_tokens


def update_embedding_config(
    provider: str,
    api_key: str,
    base_url: str,
    model: str,
    dimensions: int = 0,
) -> None:
    """Hot-update embedding config and drop the cached embedding function.

    Empty api_key falls back to the .env value. Never silently falls back to
    local models when a remote provider is selected: an incomplete remote
    config must fail loudly at first use instead of quietly computing local
    embeddings the user did not ask for.
    """
    global EMBEDDING_PROVIDER, EMBEDDING_API_KEY, EMBEDDING_BASE_URL
    global EMBEDDING_CLOUD_MODEL, EMBEDDING_DIMENSIONS

    EMBEDDING_PROVIDER = provider or "local"
    EMBEDDING_API_KEY = api_key or _ENV_EMBEDDING_API_KEY
    EMBEDDING_BASE_URL = base_url
    EMBEDDING_CLOUD_MODEL = model or "text-embedding-3-small"
    EMBEDDING_DIMENSIONS = max(int(dimensions or 0), 0)

    from src.services.embedding_service import reset_embed_fn

    reset_embed_fn()


def embedding_signature() -> str:
    """Identity of the current embedding space.

    Used to warn (never silently swap) when a config change would invalidate
    vectors already stored in Chroma. Full index compatibility is deferred.
    """
    model = EMBEDDING_CLOUD_MODEL if EMBEDDING_PROVIDER != "local" else EMBEDDING_MODEL
    base = EMBEDDING_BASE_URL if EMBEDDING_PROVIDER != "local" else ""
    dims = str(EMBEDDING_DIMENSIONS) if EMBEDDING_DIMENSIONS else ""
    return "|".join((EMBEDDING_PROVIDER, model, base, dims))


def ensure_data_dir() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    CHROMA_DIR.mkdir(parents=True, exist_ok=True)
    GEONAMES_DIR.mkdir(parents=True, exist_ok=True)
