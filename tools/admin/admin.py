#!/usr/bin/env python3
"""Xiaozhi-Reminder-Moji 极简中台配置页（admin panel）。

只用 Python 标准库 + PyYAML（中台 venv 里已有），零构建、零数据库。
只绑 127.0.0.1:8004，不对外暴露（它能改 API key、能重启中台/relay）。

面板分 6 个标签（index.html）：唤醒回复 / USB 连接 / 消息中台 /
模型与工具 / 提示词与唤醒词 / 备份。顶栏（标题、未保存指示、保存/重置）
固定在所有标签之上；保存是全局的，一次保存全部标签的改动；切标签不丢改动。

配置覆盖机制：
  面板不直接改中台的 data/.config.yaml（PyYAML 重写会丢注释），
  只读写自己拥有的小文件 data/.config.admin.yaml（不入库）。
  中台 load_config() 读完主配置后，若该文件存在则深合并覆盖同名键。
  USB 连接的参数另存一个面板拥有的 tools/relay-config.json（不入库，
  JSON——PowerShell 用 ConvertFrom-Json 原生读，YAML 得另装模块），
  moji-start.ps1 从它读参数拼 relay 命令行。

路径解析优先级：
  1. 环境变量 XIAOZHI_ADMIN_CONFIG（override 文件完整路径）
  2. 环境变量 XIAOZHI_SERVER_DIR（中台根目录）+ data/.config.admin.yaml
  3. 从本文件位置推导：<伞形仓库>/tools/admin/ -> <伞形仓库>/xiaozhi-esp32-moji-server/
     （要求该子模块已检出；Python 服务端在它里面的 main/xiaozhi-server/，
     即其下存在 main/xiaozhi-server/config.yaml；否则启动失败并提示设环境变量）
  relay 配置：环境变量 XIAOZHI_RELAY_CONFIG > <伞形仓库>/tools/relay-config.json。

接口：
  GET  /                  -> index.html
  GET  /api/ping         -> {"ok": true}
  GET  /api/config       -> 当前生效值（主配置 + override 合并），api_key 打码，
                           含下拉候选、消息中台字段、鉴权状态
  POST /api/config       -> 只接受白名单字段；只把改动的键合并进 override 文件
                           （没碰的键不写入），写前备份旧文件
  GET  /api/relay-config -> relay 当前生效值（文件值覆盖默认值）+ has_file
  POST /api/relay-config -> 校验白名单后写回 tools/relay-config.json
  GET  /api/backups      -> 最近 5 个 override 备份（文件名+时间）
  POST /api/restore      -> 把指定备份写回当前 override（写前先备份当前文件）
  POST /api/restart      -> 调 tools/moji-restart.ps1 重启中台（整条链）
  POST /api/restart-relay -> 调 moji-stop.ps1 + moji-start.ps1 重启 relay
                           （这两个脚本是整条链的，重启 relay 会连带重启中台）
  调不通 ps1 时返回手动重启命令，不假装成功。

启动（在 WSL 里，用中台同一个 venv 的 Python）：
  XIAOZHI_SERVER_DIR=/path/to/xiaozhi-esp32-moji-server \
      ~/.venvs/xiaozhi-server/bin/python tools/admin/admin.py
  不设环境变量时，若伞形仓库的子模块已检出，也能自动推导。
"""

import glob
import json
import os
import shutil
import subprocess
import sys
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import yaml


class ConfigParseError(Exception):
    """YAML 配置文件损坏。

    yaml.YAMLError 不是 OSError/ValueError 的子类，裸捕那两类拦不住它；
    单独定义成显式异常，让读配置的调用方决定报 500 还是跳过。
    """


HOST = "127.0.0.1"
PORT = 8004

# ---- 白名单与默认值 ---------------------------------------------------

# 下拉候选从中台 config.yaml 实时取（启动时读一次），不手写死列表。
# 这样 config.yaml 新增提供方（实测 TTS 已有 GPT_SOVITS_V2/V3，旧硬编码列表漏了）
# 会自动出现在下拉里，不漂移。
PROVIDER_TYPES = ["VAD", "ASR", "LLM", "VLLM", "TTS", "Memory", "Intent"]
ALLOWED_PROVIDERS = {}  # 启动时由 load_allowed_providers() 填充
ALLOWED_FUNCTIONS = []  # 同上，取自 Intent.function_call.functions


def load_allowed_providers(base_config_path):
    """从中台 config.yaml 读提供方名字与 function 候选。返回 (providers, functions)。

    providers: {VAD: [...], ASR: [...], ...}，取各类型一节的子键；
    functions: Intent.function_call.functions 列表。
    读不到时返回空（启动日志会告警；面板没 config.yaml 本来也跑不起来）。
    """
    try:
        with open(base_config_path, "r", encoding="utf-8") as f:
            cfg = yaml.safe_load(f)
    except (OSError, ValueError, yaml.YAMLError):
        return {}, []
    if not isinstance(cfg, dict):
        return {}, []
    providers = {}
    for ptype in PROVIDER_TYPES:
        section = cfg.get(ptype)
        if isinstance(section, dict):
            providers[ptype] = sorted(
                k for k in section if isinstance(k, str)
            )
        else:
            providers[ptype] = []
    functions = (
        ((cfg.get("Intent", {}) or {}).get("function_call", {}) or {}).get(
            "functions", []
        )
        or []
    )
    functions = [f for f in functions if isinstance(f, str)]
    return providers, functions


# 唤醒回复预设默认值（服务端 helloHandle.py 用同一套）
WAKEUP_REPLY_DEFAULTS = {
    "enable": True,
    "healthy": "我在",
    "network_down": "网络已断开",
    "llm_down": "LLM不可用",
    "tts_down": "TTS不可用",
}

# 消息中台队列策略默认值（服务端 notifyHandle.py 用同一套）
NOTIFY_DEFAULTS = {
    "queue_depth": 64,
    "item_ttl_seconds": 120,
    "offline_retry_delay": 5.0,
    "max_attempts": 2,
    "idle_wait_seconds": 60,
    "speak_timeout_seconds": 120,
}

# 固定话术整句音频默认值（与服务端 notifyHandle.FIXED_NOTIFY_AUDIO 同一套）：
# 3 动作 × n agent 的整句缓存；面板按动作折叠成 3 组展示。
FIXED_NOTIFY_AUDIO_DEFAULTS = {
    "Hermes 任务已完成": "config/assets/hook_notify_done.wav",
    "Hermes 需要你授权": "config/assets/hook_notify_approval.wav",
    "Hermes 需要你做出选择": "config/assets/hook_notify_clarify.wav",
    "DSH任务已完成": "config/assets/dsh_notify_done.wav",
    "DSH需要你授权": "config/assets/dsh_notify_approval.wav",
    "DSH需要你做出选择": "config/assets/dsh_notify_clarify.wav",
    "WorkBuddy任务已完成": "config/assets/workbuddy_notify_done.wav",
    "WorkBuddy需要你授权": "config/assets/workbuddy_notify_approval.wav",
    "WorkBuddy需要你做出选择": "config/assets/workbuddy_notify_clarify.wav",
    "Deva任务已完成": "config/assets/deva_notify_done.wav",
    "Deva需要你授权": "config/assets/deva_notify_approval.wav",
    "Deva需要你做出选择": "config/assets/deva_notify_clarify.wav",
}

# 固定话术：3 动作 × n agent 的整句音频。面板只改三个动作的播报文字；
# 保存后调 /api/regenerate-notify-audio，由 tools/gen-notify-audio.py 重合成
# 全部 12 条（合成逻辑、静音参数只有那一份，这里只负责转交与报错）。
NOTIFY_ACTION_KEYS = ("done", "approval", "clarify")
FIXED_TEXT_DEFAULTS = {
    "done": "任务已完成",
    "approval": "需要你授权",
    "clarify": "需要你做出选择",
}


def resolve_fixed_texts(paths, partial):
    """把面板传来的部分 fixed_texts 补成三键齐全，返回可直接校验的字典。

    面板保存走脏跟踪，只提交改动过的键（index.html collectChangedHub），而重合
    成需要三句都在。缺失键取当前生效配置，再缺回落 FIXED_TEXT_DEFAULTS——否则
    「只改一个动作」会因缺键被 validate_fixed_texts 判 400，文字已落盘、音频不更新。
    """
    current = (load_effective_config(paths).get("notify_hub") or {}).get("fixed_texts") or {}
    merged = dict(FIXED_TEXT_DEFAULTS)
    for key in NOTIFY_ACTION_KEYS:
        value = current.get(key)
        if isinstance(value, str) and value.strip():
            merged[key] = value.strip()
    for key, value in (partial or {}).items():
        if key in NOTIFY_ACTION_KEYS and isinstance(value, str):
            merged[key] = value
    return merged


def effective_edge_voice(paths, default="zh-CN-XiaoxiaoNeural"):
    """取生效配置里的 EdgeTTS 音色；固定话术缓存音频必须与当前音色一致。

    只有选中的 TTS provider 是 EdgeTTS 时才有 Edge 音色可跟；选了别的 provider
    就回落默认 Edge 音色——不能把别家 provider 的 voice 当 Edge 音色用（muse 评审 Major）。
    """
    try:
        cfg = load_effective_config(paths)
        tts_name = ((cfg.get("selected_module") or {}).get("TTS")) or "EdgeTTS"
        if tts_name != "EdgeTTS":
            return default
        voice = ((cfg.get("TTS") or {}).get("EdgeTTS") or {}).get("voice")
        if isinstance(voice, str) and voice.strip():
            return voice.strip()
    except Exception:
        pass
    return default


def _selected_tts_provider(paths) -> str:
    try:
        cfg = load_effective_config(paths)
        return str((cfg.get("selected_module") or {}).get("TTS") or "EdgeTTS")
    except Exception:
        return "EdgeTTS"


def regenerate_notify_audio(umbrella_root, paths, texts, voice=None):
    """子进程调 tools/gen-notify-audio.py 重合成整句 wav。返回 (ok, message)。"""
    if not voice:
        voice = effective_edge_voice(paths)
    try:
        import edge_tts  # noqa: F401
    except ImportError:
        return False, "当前 Python 缺少 edge_tts：请用 ~/.venvs/xiaozhi-server/bin/python 启动面板"
    script = os.path.join(umbrella_root, "tools", "gen-notify-audio.py")
    if not os.path.isfile(script):
        return False, f"找不到合成脚本：{script}"
    assets_dir = os.path.join(paths[0], "config", "assets")
    os.makedirs(assets_dir, exist_ok=True)
    cmd = [
        sys.executable, script,
        "--out", assets_dir,
        "--voice", voice,
        "--texts", json.dumps(texts, ensure_ascii=False),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired:
        return False, "音频合成超时（300 秒）；已合成的几条仍在 assets 目录"
    except OSError as exc:
        return False, f"启动合成脚本失败：{exc}"
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        return False, f"合成失败：{detail[-400:]}"
    made = sum(1 for line in (proc.stdout or "").splitlines() if line.startswith("ok "))
    message = f"已重新生成 {made} 条音频"
    provider = _selected_tts_provider(paths)
    if provider != "EdgeTTS":
        # 固定话术缓存始终由 EdgeTTS 合成；当前选的是别家 TTS 时说明白了，别让人以为跟了别家音色
        message += f"（当前 TTS provider 为 {provider}，固定话术仍用 EdgeTTS 音色 {voice}）"
    return True, message


def validate_fixed_texts(texts):
    """校验三个动作的播报文字。返回 (cleaned, error)。"""
    if not isinstance(texts, dict):
        return None, "notify_hub.fixed_texts 必须是对象"
    cleaned = {}
    for key in NOTIFY_ACTION_KEYS:
        value = texts.get(key)
        if not isinstance(value, str) or not value.strip():
            return None, f"notify_hub.fixed_texts.{key} 不能为空"
        if len(value.strip()) > 40:
            return None, f"notify_hub.fixed_texts.{key} 太长（≤40 字）"
        cleaned[key] = value.strip()
    return cleaned, None

# 面板管理的顶层字段白名单（POST /api/config 只接受这些）
TOP_LEVEL_FIELDS = {
    "prompt",
    "system_error_response",
    "end_prompt",
    "selected_module",
    "llm",
    "tts",
    "asr",
    "memory",
    "tools",
    "wakeup",
    "wakeup_replies",
    "notify_hub",
}

# relay 配置（tools/relay-config.json）。空字符串表示不传该参数、用 relay 内置默认。
RELAY_DEFAULTS = {
    "port": "",
    "vid": "0x303A",
    "pid": "0x1001",
    "target": "ws://127.0.0.1:8000",
    "path": "/gadget",
    "device_id": "",
    "sub": "",
    "log_level": "INFO",
    "log_file": "",
}
RELAY_FIELDS = [
    "port", "vid", "pid", "target", "path",
    "device_id", "sub", "log_level", "log_file",
]
RELAY_LOG_LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR"]


# ---- 路径解析 ---------------------------------------------------------

def resolve_paths():
    """返回 (server_dir, override_path, base_config_path, user_config_path)。

    找不到中台目录时抛出 RuntimeError，启动时打印明确提示。
    """
    override_env = os.environ.get("XIAOZHI_ADMIN_CONFIG", "").strip()
    server_env = os.environ.get("XIAOZHI_SERVER_DIR", "").strip()

    server_dir = None
    if server_env:
        server_dir = server_env
    else:
        # 从本文件推导：tools/admin/admin.py -> 伞形仓库根 -> 子模块。
        # 子模块是 xiaozhi-esp32-moji-server fork，Python 服务端在它里面的
        # main/xiaozhi-server/（config.yaml 与 data/ 都在那层，不在子模块根）。
        admin_dir = os.path.dirname(os.path.abspath(__file__))
        umbrella_root = os.path.dirname(os.path.dirname(admin_dir))
        submodule = os.path.join(umbrella_root, "xiaozhi-esp32-moji-server")
        for candidate in (
            os.path.join(submodule, "main", "xiaozhi-server"),
            submodule,
        ):
            if os.path.isfile(os.path.join(candidate, "config.yaml")):
                server_dir = candidate
                break

    if override_env:
        override_path = override_env
        if server_dir is None:
            server_dir = os.path.dirname(os.path.dirname(override_path))
    elif server_dir:
        override_path = os.path.join(server_dir, "data", ".config.admin.yaml")
    else:
        raise RuntimeError(
            "找不到中台目录：伞形仓库的子模块 xiaozhi-esp32-moji-server 未检出，"
            "请设置环境变量 XIAOZHI_SERVER_DIR（中台根目录）或 "
            "XIAOZHI_ADMIN_CONFIG（override 文件完整路径）后再启动。"
        )

    base_config_path = os.path.join(server_dir, "config.yaml")
    user_config_path = os.path.join(server_dir, "data", ".config.yaml")
    return server_dir, override_path, base_config_path, user_config_path


def resolve_relay_config_path(umbrella_root):
    """relay 配置文件路径：环境变量 XIAOZHI_RELAY_CONFIG > <伞形仓库>/tools/relay-config.json。"""
    env = os.environ.get("XIAOZHI_RELAY_CONFIG", "").strip()
    if env:
        return env
    return os.path.join(umbrella_root, "tools", "relay-config.json")


# ---- 配置读写 ----------------------------------------------------------

def deep_merge(base, override):
    """递归深合并，override 优先（与中台 config_loader.merge_configs 同款逻辑）。"""
    if not isinstance(base, dict) or not isinstance(override, dict):
        return override
    merged = dict(base)
    for key, value in override.items():
        if key in merged and isinstance(merged[key], dict) and isinstance(value, dict):
            merged[key] = deep_merge(merged[key], value)
        else:
            merged[key] = value
    return merged


def _read_yaml(path):
    """读 YAML 配置文件。文件不存在返回 {}；文件损坏抛 ConfigParseError。

    损坏时不得静默返回 {}：面板会把默认值当生效值展示，一保存就覆盖损坏文件。
    """
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f)
    except yaml.YAMLError as e:
        raise ConfigParseError(f"{path} 解析失败：{e}") from e
    return data if isinstance(data, dict) else {}


def load_effective_config(paths):
    """主配置（config.yaml + data/.config.yaml）与 override 合并后的生效值。只读。"""
    _, override_path, base_path, user_path = paths
    cfg = deep_merge(_read_yaml(base_path), _read_yaml(user_path))
    cfg = deep_merge(cfg, _read_yaml(override_path))
    return cfg


def mask_api_key(key):
    """api_key 打码：只留首尾各 2 位，中间用 *；太短则全打码。"""
    if not key:
        return ""
    key = str(key)
    if len(key) <= 4:
        return "*" * len(key)
    return key[:2] + "*" * (len(key) - 4) + key[-2:]


def build_config_view(cfg, paths):
    """把生效配置收敛成面板要的字段（白名单内），api_key 只给打码版。"""
    _, override_path, _, _ = paths
    sel = cfg.get("selected_module", {}) or {}
    llm_name = sel.get("LLM", "ChatGLMLLM")
    llm_cfg = (cfg.get("LLM", {}) or {}).get("ChatGLMLLM", {}) or {}
    tts_cfg = (cfg.get("TTS", {}) or {}).get("EdgeTTS", {}) or {}
    asr_cfg = (cfg.get("ASR", {}) or {}).get("FunASR", {}) or {}
    mem_cfg = (cfg.get("Memory", {}) or {}).get("mem_local_short", {}) or {}
    funcs = ((cfg.get("Intent", {}) or {}).get("function_call", {}) or {}).get(
        "functions", []
    ) or []
    replies = dict(WAKEUP_REPLY_DEFAULTS)
    replies.update(cfg.get("wakeup_replies", {}) or {})
    # 消息中台：队列策略取生效值、缺失用默认值；音频映射取生效值覆盖内置默认；
    # 鉴权只给状态（已配置/未配置），key 的值永不经接口返回。
    hub_cfg = cfg.get("notify_hub", {}) or {}
    notify = {}
    for key, default in NOTIFY_DEFAULTS.items():
        value = hub_cfg.get(key, default)
        notify[key] = value if isinstance(value, (int, float)) else default
    audio = dict(FIXED_NOTIFY_AUDIO_DEFAULTS)
    audio_override = hub_cfg.get("fixed_notify_audio", {}) or {}
    if isinstance(audio_override, dict):
        for key, value in audio_override.items():
            if isinstance(key, str) and isinstance(value, str) and value.strip():
                audio[key] = value
    # 面板只给三个动作的状态（已生成 / 缺几条），不暴露 agent 维度，也不允许改路径。
    server_dir = paths[0]
    fixed_notify = []
    for action in ("任务已完成", "需要你授权", "需要你做出选择"):
        files = {text: path for text, path in audio.items() if text.endswith(action)}
        missing = [
            text for text, path in files.items()
            if not os.path.isfile(os.path.join(server_dir, path))
        ]
        fixed_notify.append({
            "action": action,
            "total": len(files),
            "missing": len(missing),
        })
    texts = dict(FIXED_TEXT_DEFAULTS)
    text_override = hub_cfg.get("fixed_texts", {}) or {}
    if isinstance(text_override, dict):
        for key in FIXED_TEXT_DEFAULTS:
            value = text_override.get(key)
            if isinstance(value, str) and value.strip():
                texts[key] = value.strip()
    auth_key = (cfg.get("server", {}) or {}).get("auth_key", "") or ""
    auth_configured = bool(auth_key) and "你" not in str(auth_key)
    return {
        "has_override": os.path.isfile(override_path),
        "override_path": override_path,
        # 下拉候选（以后端为准，前端直接用它渲染，避免两边硬编码漂移）
        "allowed": {
            "selected_module": ALLOWED_PROVIDERS,
            "functions": ALLOWED_FUNCTIONS,
        },
        "config": {
            "prompt": cfg.get("prompt", "") or "",
            "system_error_response": cfg.get("system_error_response", "") or "",
            "end_prompt": {
                "enable": bool((cfg.get("end_prompt", {}) or {}).get("enable", False)),
                "prompt": (cfg.get("end_prompt", {}) or {}).get("prompt", "") or "",
            },
            "selected_module": {
                k: sel.get(k, "") for k in
                ["VAD", "ASR", "LLM", "VLLM", "TTS", "Memory", "Intent"]
            },
            "llm": {
                "provider": llm_name,
                "model_name": llm_cfg.get("model_name", "") or "",
                # 只返回打码版，真实 key 永不经接口外泄
                "api_key_masked": mask_api_key(llm_cfg.get("api_key", "")),
                "api_key_set": bool(llm_cfg.get("api_key")),
                "url": llm_cfg.get("url", "") or "",
            },
            "tts": {
                "provider": sel.get("TTS", "EdgeTTS"),
                "voice": tts_cfg.get("voice", "") or "",
            },
            "asr": {
                "provider": sel.get("ASR", "FunASR"),
                "model_dir": asr_cfg.get("model_dir", "") or "",
                "language": asr_cfg.get("language", "") or "",
            },
            "memory": {
                "provider": sel.get("Memory", "nomem"),
                "mem_local_short_llm": mem_cfg.get("llm", "") or "",
            },
            "tools": {
                "functions": [f for f in funcs if f in ALLOWED_FUNCTIONS],
            },
            "wakeup": {
                "enable_cache": bool(cfg.get("enable_wakeup_words_response_cache", False)),
                "wakeup_words": list(cfg.get("wakeup_words", []) or []),
            },
            "wakeup_replies": replies,
            "notify_hub": dict(notify, fixed_texts=texts),
            "fixed_notify": fixed_notify,
            # 只给状态，不给值：已配置 = 配置文件里固定了 server.auth_key
            "notify_auth_configured": auth_configured,
        },
    }


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_and_build_override(payload, old_override):
    """校验 POST 的 JSON，返回 (override_dict, error_message)。

    只接受白名单字段；类型、范围与下拉选项不对就返回明确错误（400）。
    只返回本次提交的字段（前端只发改动过的键），调用方负责合并进旧 override。
    api_key 特殊处理：前端没改动时不传该字段（或传打码值），此时保留旧 override 里的值。
    """
    if not isinstance(payload, dict):
        return None, "请求体必须是 JSON 对象"
    unknown = set(payload) - TOP_LEVEL_FIELDS
    if unknown:
        return None, f"不接受的字段：{', '.join(sorted(unknown))}"

    override = {}

    if "prompt" in payload:
        if not isinstance(payload["prompt"], str):
            return None, "prompt 必须是字符串"
        override["prompt"] = payload["prompt"]

    if "system_error_response" in payload:
        if not isinstance(payload["system_error_response"], str):
            return None, "system_error_response 必须是字符串"
        override["system_error_response"] = payload["system_error_response"]

    if "end_prompt" in payload:
        ep = payload["end_prompt"]
        if not isinstance(ep, dict):
            return None, "end_prompt 必须是对象"
        if set(ep) - {"enable", "prompt"}:
            return None, "end_prompt 只接受 enable / prompt"
        if "enable" in ep and not isinstance(ep["enable"], bool):
            return None, "end_prompt.enable 必须是 true/false"
        if "prompt" in ep and not isinstance(ep["prompt"], str):
            return None, "end_prompt.prompt 必须是字符串"
        override["end_prompt"] = ep

    if "selected_module" in payload:
        sm = payload["selected_module"]
        if not isinstance(sm, dict):
            return None, "selected_module 必须是对象"
        for k, v in sm.items():
            if k not in ALLOWED_PROVIDERS:
                return None, f"selected_module 不接受 {k}"
            if v not in ALLOWED_PROVIDERS[k]:
                return None, f"selected_module.{k} 的值 {v!r} 不在可选列表里"
        override["selected_module"] = sm

    if "llm" in payload:
        llm = payload["llm"]
        if not isinstance(llm, dict):
            return None, "llm 必须是对象"
        if set(llm) - {"model_name", "api_key", "url"}:
            return None, "llm 只接受 model_name / api_key / url（仅 ChatGLMLLM）"
        entry = {}
        if "model_name" in llm:
            if not isinstance(llm["model_name"], str):
                return None, "llm.model_name 必须是字符串"
            entry["model_name"] = llm["model_name"]
        if "url" in llm:
            if not isinstance(llm["url"], str):
                return None, "llm.url 必须是字符串"
            if llm["url"].strip() and not (
                llm["url"].strip().startswith("http://")
                or llm["url"].strip().startswith("https://")
            ):
                return None, "llm.url 必须是 http:// 或 https:// 开头的地址"
            entry["url"] = llm["url"]
        # api_key：只有传了真实新值（不含 * 且非空）才覆盖；否则保留旧 override 的值
        new_key = llm.get("api_key")
        if isinstance(new_key, str) and new_key and "*" not in new_key:
            entry["api_key"] = new_key
        elif isinstance(old_override, dict):
            old_key = ((old_override.get("LLM", {}) or {}).get("ChatGLMLLM", {}) or {}).get("api_key")
            if old_key:
                entry["api_key"] = old_key
        if entry:
            override["LLM"] = {"ChatGLMLLM": entry}

    if "tts" in payload:
        tts = payload["tts"]
        if not isinstance(tts, dict) or set(tts) - {"voice"}:
            return None, "tts 只接受 voice（仅 EdgeTTS）"
        if "voice" in tts and not isinstance(tts["voice"], str):
            return None, "tts.voice 必须是字符串"
        if tts:
            override["TTS"] = {"EdgeTTS": dict(tts)}

    if "asr" in payload:
        asr = payload["asr"]
        if not isinstance(asr, dict) or set(asr) - {"model_dir", "language"}:
            return None, "asr 只接受 model_dir / language（仅 FunASR）"
        for k, v in asr.items():
            if not isinstance(v, str):
                return None, f"asr.{k} 必须是字符串"
        if asr:
            override["ASR"] = {"FunASR": dict(asr)}

    if "memory" in payload:
        mem = payload["memory"]
        if not isinstance(mem, dict) or set(mem) - {"provider", "mem_local_short_llm"}:
            return None, "memory 只接受 provider / mem_local_short_llm"
        if "provider" in mem and mem["provider"] not in ALLOWED_PROVIDERS["Memory"]:
            return None, f"memory.provider 的值 {mem['provider']!r} 不在可选列表里"
        if "mem_local_short_llm" in mem:
            if mem["mem_local_short_llm"] and mem["mem_local_short_llm"] not in ALLOWED_PROVIDERS["LLM"]:
                return None, "memory.mem_local_short_llm 必须是已有的 LLM 提供方名字"
        mem_override = {}
        if "mem_local_short_llm" in mem and mem["mem_local_short_llm"]:
            mem_override["mem_local_short"] = {"llm": mem["mem_local_short_llm"]}
        if mem_override:
            override["Memory"] = mem_override
        # provider 本身写进 selected_module.Memory（上面已处理）；这里不再重复

    if "tools" in payload:
        tools = payload["tools"]
        if not isinstance(tools, dict) or set(tools) - {"functions"}:
            return None, "tools 只接受 functions"
        funcs = tools.get("functions", [])
        if not isinstance(funcs, list) or not all(isinstance(f, str) for f in funcs):
            return None, "tools.functions 必须是字符串数组"
        bad = [f for f in funcs if f not in ALLOWED_FUNCTIONS]
        if bad:
            return None, f"tools.functions 里有不在候选列表里的项：{', '.join(bad)}"
        override["Intent"] = {"function_call": {"functions": list(funcs)}}

    if "wakeup" in payload:
        wu = payload["wakeup"]
        if not isinstance(wu, dict) or set(wu) - {"enable_cache", "wakeup_words"}:
            return None, "wakeup 只接受 enable_cache / wakeup_words"
        if "enable_cache" in wu:
            if not isinstance(wu["enable_cache"], bool):
                return None, "wakeup.enable_cache 必须是 true/false"
            override["enable_wakeup_words_response_cache"] = wu["enable_cache"]
        if "wakeup_words" in wu:
            words = wu["wakeup_words"]
            if not isinstance(words, list) or not all(isinstance(w, str) for w in words):
                return None, "wakeup.wakeup_words 必须是字符串数组"
            override["wakeup_words"] = [w for w in words if w.strip()]

    if "wakeup_replies" in payload:
        wr = payload["wakeup_replies"]
        if not isinstance(wr, dict) or set(wr) - {
            "enable", "healthy", "network_down", "llm_down", "tts_down"
        }:
            return None, "wakeup_replies 只接受 enable / healthy / network_down / llm_down / tts_down"
        if "enable" in wr and not isinstance(wr["enable"], bool):
            return None, "wakeup_replies.enable 必须是 true/false"
        for k in ["healthy", "network_down", "llm_down", "tts_down"]:
            if k in wr and not isinstance(wr[k], str):
                return None, f"wakeup_replies.{k} 必须是字符串"
        if wr.get("enable", True):
            for k in ["healthy", "network_down", "llm_down", "tts_down"]:
                if k in wr and not wr[k].strip():
                    return None, f"wakeup_replies.{k} 启用时不能为空"
        override["wakeup_replies"] = wr

    if "notify_hub" in payload:
        hub = payload["notify_hub"]
        if not isinstance(hub, dict):
            return None, "notify_hub 必须是对象"
        if set(hub) - {
            "queue_depth", "item_ttl_seconds", "offline_retry_delay",
            "max_attempts", "idle_wait_seconds", "speak_timeout_seconds",
            "fixed_texts",
        }:
            return None, "notify_hub 只接受 6 个队列策略字段与 fixed_texts"
        entry = {}
        if "queue_depth" in hub:
            if not _is_int(hub["queue_depth"]) or hub["queue_depth"] < 1:
                return None, "notify_hub.queue_depth 必须是 >= 1 的整数"
            entry["queue_depth"] = hub["queue_depth"]
        if "item_ttl_seconds" in hub:
            if not _is_int(hub["item_ttl_seconds"]) or hub["item_ttl_seconds"] < 1:
                return None, "notify_hub.item_ttl_seconds 必须是 >= 1 的整数（秒）"
            entry["item_ttl_seconds"] = hub["item_ttl_seconds"]
        if "offline_retry_delay" in hub:
            if not _is_number(hub["offline_retry_delay"]) or hub["offline_retry_delay"] < 0:
                return None, "notify_hub.offline_retry_delay 必须是 >= 0 的数字（秒）"
            entry["offline_retry_delay"] = hub["offline_retry_delay"]
        if "max_attempts" in hub:
            if not _is_int(hub["max_attempts"]) or not 0 <= hub["max_attempts"] <= 10:
                return None, "notify_hub.max_attempts 必须是 0~10 的整数（次）"
            entry["max_attempts"] = hub["max_attempts"]
        if "idle_wait_seconds" in hub:
            if not _is_int(hub["idle_wait_seconds"]) or hub["idle_wait_seconds"] < 0:
                return None, "notify_hub.idle_wait_seconds 必须是 >= 0 的整数（秒）"
            entry["idle_wait_seconds"] = hub["idle_wait_seconds"]
        if "speak_timeout_seconds" in hub:
            if not _is_int(hub["speak_timeout_seconds"]) or hub["speak_timeout_seconds"] < 1:
                return None, "notify_hub.speak_timeout_seconds 必须是 >= 1 的整数（秒）"
            entry["speak_timeout_seconds"] = hub["speak_timeout_seconds"]
        if "fixed_texts" in hub:
            cleaned, err = validate_fixed_texts(hub["fixed_texts"])
            if err:
                return None, err
            entry["fixed_texts"] = cleaned
        if entry:
            override["notify_hub"] = entry

    return override, None


def _backup_path_for(override_path):
    """生成不与已有备份冲突的备份路径：同秒内多次保存时追加 -1/-2 序号，不覆盖上一个回滚点。"""
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    candidate = f"{override_path}.bak.{stamp}"
    n = 1
    while os.path.exists(candidate):
        candidate = f"{override_path}.bak.{stamp}-{n}"
        n += 1
    return candidate


def write_override(paths, override):
    """写回 override 文件：先写临时文件再 rename（原子替换，中途断电不留截断文件）。
    写前备份旧文件为 .bak.<时间戳>。返回 (backup_path, error)。
    """
    _, override_path, _, _ = paths
    backup_path = None
    tmp_path = None
    try:
        os.makedirs(os.path.dirname(override_path), exist_ok=True)
        if os.path.isfile(override_path):
            backup_path = _backup_path_for(override_path)
            shutil.copy2(override_path, backup_path)
        tmp_path = override_path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            yaml.safe_dump(override, f, allow_unicode=True, sort_keys=False)
        os.replace(tmp_path, override_path)  # 同目录 rename，原子替换
        tmp_path = None
        return backup_path, None
    except OSError as e:
        return None, f"写文件失败：{e}"
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def list_backups(override_path, limit=5):
    """列出最近 limit 个 override 备份（文件名+时间），新的在前。没有返回 []。"""
    pattern = override_path + ".bak.*"
    entries = []
    for path in glob.glob(pattern):
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        entries.append({
            "file": os.path.basename(path),
            "mtime": datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M:%S"),
            "size": os.path.getsize(path),
        })
    entries.sort(key=lambda e: e["mtime"], reverse=True)
    return entries[:limit]


def restore_backup(paths, filename):
    """把指定备份写回当前 override 文件。写前先备份当前文件（恢复本身也可撤销）。
    filename 只接受同目录下的 .bak.<时间戳>  basename，防路径穿越。返回 (backup_path, error)。
    """
    _, override_path, _, _ = paths
    base = os.path.basename(filename or "")
    if not base.startswith(os.path.basename(override_path) + ".bak."):
        return None, f"不接受的备份文件：{filename!r}"
    backup_file = os.path.join(os.path.dirname(override_path), base)
    if not os.path.isfile(backup_file):
        return None, f"备份文件不存在：{base}"
    try:
        with open(backup_file, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f)
        if data is not None and not isinstance(data, dict):
            return None, f"备份文件内容不是对象：{base}"
    except (OSError, ValueError, yaml.YAMLError) as e:
        return None, f"读备份文件失败：{e}"
    # 先备份当前文件，再把备份内容写回
    backup_path = None
    try:
        os.makedirs(os.path.dirname(override_path), exist_ok=True)
        if os.path.isfile(override_path):
            backup_path = _backup_path_for(override_path)
            shutil.copy2(override_path, backup_path)
        shutil.copy2(backup_file, override_path)
        return backup_path, None
    except OSError as e:
        return None, f"恢复失败：{e}"


# ---- relay 配置 ---------------------------------------------------------

def read_relay_config(relay_config_path):
    """读 relay 配置：文件值覆盖默认值；文件不存在返回默认值。返回 (config_dict, has_file)。"""
    cfg = dict(RELAY_DEFAULTS)
    has_file = os.path.isfile(relay_config_path)
    if has_file:
        try:
            with open(relay_config_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                for key in RELAY_FIELDS:
                    if key in data and isinstance(data[key], str):
                        cfg[key] = data[key]
        except (OSError, ValueError):
            pass
    return cfg, has_file


def validate_relay_config(payload):
    """校验 POST /api/relay-config 的 JSON，返回 (cleaned_dict, error_message)。"""
    if not isinstance(payload, dict):
        return None, "请求体必须是 JSON 对象"
    unknown = set(payload) - set(RELAY_FIELDS)
    if unknown:
        return None, f"不接受的字段：{', '.join(sorted(unknown))}"
    cleaned = {}
    for key, value in payload.items():
        if not isinstance(value, str):
            return None, f"relay.{key} 必须是字符串"
        cleaned[key] = value
    if "vid" in cleaned:
        if not _is_hex_or_dec(cleaned["vid"]):
            return None, "relay.vid 必须是十六进制（如 0x303A）或十进制数字"
    if "pid" in cleaned:
        if not _is_hex_or_dec(cleaned["pid"]):
            return None, "relay.pid 必须是十六进制（如 0x1001）或十进制数字"
    if "target" in cleaned:
        target = cleaned["target"].strip()
        if not target:
            return None, "relay.target 不能为空"
        if not (target.startswith("ws://") or target.startswith("wss://")):
            return None, "relay.target 必须是 ws:// 或 wss:// 开头的地址"
        if any(c in target for c in "*?["):
            return None, "relay.target 不能含通配符 * ? [（进程匹配会用它做模式）"
        cleaned["target"] = target
    if "path" in cleaned:
        if not cleaned["path"].strip().startswith("/"):
            return None, "relay.path 必须以 / 开头（如 /gadget）"
    if "log_level" in cleaned:
        if cleaned["log_level"] not in RELAY_LOG_LEVELS:
            return None, f"relay.log_level 必须是 {', '.join(RELAY_LOG_LEVELS)} 之一"
    return cleaned, None


def _is_hex_or_dec(value):
    if not isinstance(value, str) or not value.strip():
        return False
    text = value.strip()
    try:
        int(text, 0)
        return True
    except ValueError:
        return False


def write_relay_config(relay_config_path, new_values):
    """写回 relay 配置：保留文件里已有的未知键（如 _comment），只更新传来的已知字段。
    不做 .bak 备份（文件小、面板随时可重写回默认值）。返回 error 或 None。"""
    try:
        existing = {}
        if os.path.isfile(relay_config_path):
            with open(relay_config_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                existing = data
        merged = dict(existing)
        merged.update(new_values)
        os.makedirs(os.path.dirname(relay_config_path), exist_ok=True)
        with open(relay_config_path, "w", encoding="utf-8") as f:
            json.dump(merged, f, ensure_ascii=False, indent=2, sort_keys=True)
            f.write("\n")
        return None
    except (OSError, ValueError) as e:
        return f"写 relay 配置失败：{e}"


# ---- 重启 ---------------------------------------------------------------

def _windows_path(wsl_path):
    """WSL 路径转 Windows 路径（调 powershell.exe 用），转不了返回 None。"""
    try:
        r = subprocess.run(
            ["wslpath", "-w", wsl_path],
            capture_output=True, text=True, timeout=10,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


_PS_ABS_CANDIDATES = (
    "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
    "/mnt/c/Program Files/PowerShell/7/pwsh.exe",
)


def _find_powershell():
    """找 PowerShell：先查 PATH，再查 Windows 常见绝对路径。

    WSL 的 PATH 里不一定有 /mnt/c/Windows/System32（登录 shell 精简或 cron 语境），
    shutil.which 会直接落空；但绝对路径在跨盘挂载下始终可执行。
    """
    for name in ("powershell.exe", "pwsh.exe"):
        found = shutil.which(name)
        if found:
            return found
    for path in _PS_ABS_CANDIDATES:
        if os.path.isfile(path):
            return path
    return None


def _run_ps1(ps1_path):
    """跑一个 ps1（经 powershell.exe）。返回 (ok, message, manual_command)。

    ok 为 False 时绝不谎称成功，调用方把 manual_command 原样告诉用户。
    手动命令给 Windows 路径——用户是在 Windows PowerShell 里粘贴执行。
    """
    win_ps1 = _windows_path(ps1_path)
    if win_ps1:
        manual = (
            f'powershell -NoProfile -ExecutionPolicy Bypass -File "{win_ps1}"'
            "（在 Windows PowerShell 里执行）"
        )
    else:
        manual = (
            f'powershell -NoProfile -ExecutionPolicy Bypass -File "{ps1_path}"'
            "（在 WSL 里执行，或在 Windows 里换成 C:\\ 路径）"
        )
    if not os.path.isfile(ps1_path):
        return False, f"找不到 {os.path.basename(ps1_path)}", manual
    powershell = _find_powershell()
    if not powershell:
        return False, "找不到 powershell.exe / pwsh.exe，请在 Windows PowerShell 里手动执行", manual
    if not win_ps1:
        return False, "WSL 路径转 Windows 路径失败，请手动执行", manual
    try:
        r = subprocess.run(
            [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", win_ps1],
            capture_output=True, text=True, timeout=120,
        )
    except subprocess.TimeoutExpired:
        return False, "命令 120 秒未返回（可能已在执行），请看中台日志确认", manual
    except OSError as e:
        return False, f"启动 powershell 失败：{e}", manual
    out = (r.stdout or "") + (r.stderr or "")
    if r.returncode == 0:
        return True, out.strip()[-500:] or "已执行", None
    return False, f"返回码 {r.returncode}：{out[-500:]}", manual


def do_restart(umbrella_root):
    """重启中台：调 tools/moji-restart.ps1（停 → 等 8000 端口释放 → 起）。
    返回 (restarted: bool, message: str, manual_command: str|None)。"""
    ps1 = os.path.join(umbrella_root, "tools", "moji-restart.ps1")
    ok, message, manual = _run_ps1(ps1)
    if ok:
        return True, "已执行 moji-restart.ps1（停 → 等 8000 端口释放 → 起）", None
    return False, message, manual


def do_restart_relay(umbrella_root):
    """重启 relay：调 moji-stop.ps1 再调 moji-start.ps1（现成的停/起逻辑）。

    注意：这两个脚本是整条链的（停 relay+中台、起中台+relay），
    所以重启 relay 会连带重启中台；改 USB 参数后用它，改中台配置后用重启中台即可。
    返回 (restarted: bool, message: str, manual_command: str|None)。
    """
    stop_ps1 = os.path.join(umbrella_root, "tools", "moji-stop.ps1")
    start_ps1 = os.path.join(umbrella_root, "tools", "moji-start.ps1")
    ok, message, manual = _run_ps1(stop_ps1)
    if not ok:
        return False, f"停 relay 失败：{message}", manual
    ok, message, manual = _run_ps1(start_ps1)
    if not ok:
        return False, f"起 relay 失败（中台可能已停）：{message}", manual
    return True, "已执行 moji-stop.ps1 + moji-start.ps1（relay 与中台都已重启）", None


# ---- HTTP 服务 ------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    paths = None          # (server_dir, override_path, base_config_path, user_config_path)
    umbrella_root = None
    admin_dir = None
    relay_config_path = None

    def log_message(self, fmt, *args):  # 保持日志安静，只打关键行
        sys.stderr.write("[admin] " + fmt % args + "\n")

    # -- helpers --
    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_html(self):
        index_path = os.path.join(self.admin_dir, "index.html")
        try:
            with open(index_path, "rb") as f:
                body = f.read()
        except OSError as e:
            self.send_response(500)
            self.end_headers()
            self.wfile.write(f"index.html 缺失：{e}".encode("utf-8"))
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _origin_ok(self):
        """挡 CSRF：跨站页面发来的 POST 会带异源 Origin，直接拒。

        本机页面（http://127.0.0.1:8004）与命令行（无 Origin 头）放行。
        配合下面 Content-Type: application/json 的强制校验，跨站 simple request
        （text/plain / form）也进不来——面板能改 api_key、能重启服务，不能只靠「绑本机」。
        """
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return True
        return origin in (f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}")

    def _send_broken_config(self, e):
        """配置/override 文件损坏时的统一响应：500 + 指明恢复途径。

        必须报 JSON 而不是让异常断连——断连时前端只显示「连不上配置服务」，
        误导为服务未启动。restore 不读损坏的 override，仍可救。
        """
        self._send_json({
            "ok": False,
            "error": f"配置文件损坏：{e}；可手改该文件，或调 /api/restore 回滚备份",
        }, status=500)

    def _read_json_body(self):
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            return None, "Content-Type 必须是 application/json（挡跨站表单提交）"
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None, "Content-Length 非法"
        if length <= 0 or length > 1_000_000:
            return None, "请求体为空或过大（>1MB）"
        try:
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8")), None
        except (ValueError, UnicodeDecodeError) as e:
            return None, f"JSON 解析失败：{e}"

    # -- routes --
    def do_GET(self):
        if self.path in ("/", "/index.html"):
            self._send_html()
        elif self.path == "/api/ping":
            self._send_json({"ok": True})
        elif self.path == "/api/config":
            try:
                cfg = load_effective_config(self.paths)
                self._send_json({"ok": True, **build_config_view(cfg, self.paths)})
            except OSError as e:
                self._send_json({"ok": False, "error": f"读配置失败：{e}"}, status=500)
            except ConfigParseError as e:
                self._send_broken_config(e)
        elif self.path == "/api/relay-config":
            try:
                cfg, has_file = read_relay_config(self.relay_config_path)
                self._send_json({
                    "ok": True,
                    "has_file": has_file,
                    "relay_config_path": self.relay_config_path,
                    "config": cfg,
                })
            except OSError as e:
                self._send_json({"ok": False, "error": f"读 relay 配置失败：{e}"}, status=500)
        elif self.path == "/api/backups":
            backups = list_backups(self.paths[1])
            self._send_json({"ok": True, "backups": backups})
        else:
            self._send_json({"ok": False, "error": "未知接口"}, status=404)

    def do_POST(self):
        # 所有写接口（含 restart，不读 body）先过 Origin 校验，挡跨站伪造请求。
        if not self._origin_ok():
            self._send_json({"ok": False, "error": "跨站请求被拒绝（Origin 不匹配）"}, status=403)
            return
        if self.path == "/api/config":
            payload, err = self._read_json_body()
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            # fixed_texts 面板只提交改动的键，这里先按生效配置补齐三键再校验，
            # 否则「只改一个动作」会被判缺键 400（B1）。
            hub = (payload or {}).get("notify_hub")
            if isinstance(hub, dict) and "fixed_texts" in hub:
                partial = hub.get("fixed_texts")
                if not isinstance(partial, dict):
                    self._send_json({"ok": False, "error": "fixed_texts 必须是对象"}, status=400)
                    return
                payload = dict(payload or {})
                try:
                    payload["notify_hub"] = dict(hub, fixed_texts=resolve_fixed_texts(self.paths, partial))
                except ConfigParseError as e:
                    self._send_broken_config(e)
                    return
            try:
                old_override = _read_yaml(self.paths[1])
            except ConfigParseError as e:
                self._send_broken_config(e)
                return
            override, err = validate_and_build_override(payload, old_override)
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            # 只提交改动过的键：把本次字段合并进旧 override 再写回，没碰的键不写入。
            merged = deep_merge(old_override, override)
            backup, err = write_override(self.paths, merged)
            if err:
                self._send_json({"ok": False, "error": err}, status=500)
                return
            self._send_json({"ok": True, "backup": backup})
        elif self.path == "/api/relay-config":
            payload, err = self._read_json_body()
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            cleaned, err = validate_relay_config(payload)
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            err = write_relay_config(self.relay_config_path, cleaned)
            if err:
                self._send_json({"ok": False, "error": err}, status=500)
                return
            self._send_json({"ok": True})
        elif self.path == "/api/restore":
            payload, err = self._read_json_body()
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            if not isinstance(payload, dict) or not payload.get("file"):
                self._send_json({"ok": False, "error": "请传备份文件名 file"}, status=400)
                return
            backup, err = restore_backup(self.paths, payload["file"])
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            self._send_json({"ok": True, "backup": backup})
        elif self.path == "/api/restart":
            restarted, message, manual = do_restart(self.umbrella_root)
            self._send_json({
                "ok": restarted,
                "restarted": restarted,
                "message": message,
                "manual_command": manual,
            })
        elif self.path == "/api/restart-relay":
            restarted, message, manual = do_restart_relay(self.umbrella_root)
            self._send_json({
                "ok": restarted,
                "restarted": restarted,
                "message": message,
                "manual_command": manual,
            })
        elif self.path == "/api/regenerate-notify-audio":
            payload, err = self._read_json_body()
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            partial = (payload or {}).get("fixed_texts")
            if partial is not None and not isinstance(partial, dict):
                self._send_json({"ok": False, "error": "fixed_texts 必须是对象"}, status=400)
                return
            try:
                texts, err = validate_fixed_texts(resolve_fixed_texts(self.paths, partial))
            except ConfigParseError as e:
                self._send_broken_config(e)
                return
            if err:
                self._send_json({"ok": False, "error": err}, status=400)
                return
            ok, message = regenerate_notify_audio(self.umbrella_root, self.paths, texts)
            self._send_json({"ok": ok, "message": message})
        elif self.path == "/api/usb-reset":
            # USB 链路复位：pnputil 重启 hub 面，专治设备节点卡死。需要管理员权限；
            # 非提权执行会失败，如实返回脚本输出与手动命令，不谎称成功。
            ps1 = os.path.join(self.umbrella_root, "tools", "usb_hub_reset.ps1")
            ok, message, manual = _run_ps1(ps1)
            self._send_json({
                "ok": ok,
                "restarted": ok,
                "message": (message or "")[-1500:],
                "manual_command": manual,
            })
        else:
            self._send_json({"ok": False, "error": "未知接口"}, status=404)


def main():
    global ALLOWED_PROVIDERS, ALLOWED_FUNCTIONS
    try:
        paths = resolve_paths()
    except RuntimeError as e:
        print(f"[admin] 启动失败：{e}", file=sys.stderr)
        print("[admin] 可设置：XIAOZHI_SERVER_DIR=<中台根目录> 或 "
              "XIAOZHI_ADMIN_CONFIG=<override 文件完整路径>", file=sys.stderr)
        return 1
    server_dir, override_path, base_path, user_path = paths
    admin_dir = os.path.dirname(os.path.abspath(__file__))
    umbrella_root = os.path.dirname(os.path.dirname(admin_dir))
    relay_config_path = resolve_relay_config_path(umbrella_root)

    # 下拉候选从 config.yaml 实时取；取不到就告警（下拉会空，保存也会被拦）。
    ALLOWED_PROVIDERS, ALLOWED_FUNCTIONS = load_allowed_providers(base_path)
    if not ALLOWED_PROVIDERS:
        print(f"[admin] 警告：{base_path} 里没读到提供方，下拉会是空的。", file=sys.stderr)
    else:
        counts = {k: len(v) for k, v in ALLOWED_PROVIDERS.items()}
        print(f"[admin] 下拉候选（取自 config.yaml）：{counts}；"
              f"工具 {len(ALLOWED_FUNCTIONS)} 个")

    print(f"[admin] 中台目录：{server_dir}")
    print(f"[admin] 主配置：{base_path}")
    print(f"[admin] 用户配置：{user_path}（存在={os.path.isfile(user_path)}）")
    print(f"[admin] override 文件：{override_path}（存在={os.path.isfile(override_path)}）")
    print(f"[admin] relay 配置：{relay_config_path}（存在={os.path.isfile(relay_config_path)}）")
    print(f"[admin] 只绑 {HOST}:{PORT}，地址：http://{HOST}:{PORT}/")

    Handler.paths = paths
    Handler.umbrella_root = umbrella_root
    Handler.admin_dir = admin_dir
    Handler.relay_config_path = relay_config_path
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    print("[admin] 已启动，按 Ctrl+C 停止。", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[admin] 已停止。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())