"""LLM_CLOUD_TIMEOUT 配置项的行为测试。

背景（issue #37）：性能测试（`/model-benchmark`）的云端超时原先硬编码 120s，
而它是全项目单次请求体量最大的一条（完整 extraction schema + few-shot + 整章
正文），最容易撞上中转站网关的上限。现改为可用环境变量调整。

这些测试钉死三件事：
1. 不设环境变量时仍是 120 —— 默认行为不变，升级不能悄悄改语义；
2. 合法值生效；
3. 非法值 / 越界值不会让 sidecar 起不来 —— 回落默认或裁剪到 [30, 3600]。

真实拆书路径（recall 600s / vote 300s / 世界结构 180-500s / 问答 180s）不在
本项范围内，它们是各自按任务调优的硬编码。
"""

import importlib

import pytest

from src.infra import config as cfg


def _reload_with(monkeypatch, value):
    """按给定环境变量重载 config，返回 LLM_CLOUD_TIMEOUT。"""
    if value is None:
        monkeypatch.delenv("LLM_CLOUD_TIMEOUT", raising=False)
    else:
        monkeypatch.setenv("LLM_CLOUD_TIMEOUT", value)
    reloaded = importlib.reload(cfg)
    try:
        return reloaded.LLM_CLOUD_TIMEOUT
    finally:
        # 还原模块状态，避免污染同一进程里的其他测试
        monkeypatch.delenv("LLM_CLOUD_TIMEOUT", raising=False)
        importlib.reload(cfg)


def test_default_is_120_when_unset(monkeypatch):
    assert _reload_with(monkeypatch, None) == 120


def test_explicit_value_is_honoured(monkeypatch):
    assert _reload_with(monkeypatch, "300") == 300


def test_blank_falls_back_to_default(monkeypatch):
    # 空串不能让 int("") 抛出去 —— 那是桌面端 sidecar 起不来
    assert _reload_with(monkeypatch, "") == 120
    assert _reload_with(monkeypatch, "   ") == 120


def test_non_numeric_falls_back_to_default(monkeypatch):
    assert _reload_with(monkeypatch, "abc") == 120
    assert _reload_with(monkeypatch, "12.5") == 120


def test_below_floor_is_clamped(monkeypatch):
    # 30s 是下限：再小会让正常请求全部超时
    assert _reload_with(monkeypatch, "1") == 30
    assert _reload_with(monkeypatch, "0") == 30
    assert _reload_with(monkeypatch, "-500") == 30


def test_above_ceiling_is_clamped(monkeypatch):
    # 3600s 是上限：过大只是让失败来得更晚
    assert _reload_with(monkeypatch, "99999") == 3600


@pytest.mark.parametrize("raw,expected", [("30", 30), ("120", 120), ("3600", 3600)])
def test_boundaries_are_kept_exactly(monkeypatch, raw, expected):
    assert _reload_with(monkeypatch, raw) == expected


def test_benchmark_reads_the_configured_value(monkeypatch):
    """settings.py 的 benchmark 必须真的读这个值，而不是继续写死 120。"""
    import inspect

    from src.api.routes import settings as settings_module

    src = inspect.getsource(settings_module.run_model_benchmark)
    assert "LLM_CLOUD_TIMEOUT" in src, (
        "benchmark 未读取 LLM_CLOUD_TIMEOUT —— 改动没有接到真实路径上"
    )
    assert "120 if is_cloud else 600" not in src, (
        "benchmark 仍写死 120 —— 配置项没生效"
    )
