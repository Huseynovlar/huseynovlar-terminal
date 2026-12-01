"""Internal OpenAI-compatible FreeLLMAPI gateway with automatic multi-provider failover.

Runs strictly inside the private Docker network `huseynovlar_webhooks` (port 3001).
Routes `/v1/chat/completions` (streaming & non-streaming) across configured free/low-cost
Chinese and Western LLM pools (OpenRouter :free, NVIDIA NIM, OrcaRouter, Groq, Gemini,
Cerebras, DeepSeek) with automatic failover on HTTP 429 / 5xx / timeout.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

app = FastAPI(title="Huseynovlar FreeLLMAPI Gateway", version="1.0.0")


@dataclass(frozen=True)
class ProviderRoute:
    name: str
    base_url: str
    api_key: str
    default_model: str
    kind: str = "openai"  # "openai" | "gemini"


def _load_etc_env(path: str = "/etc/huseynovlar/config.env") -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        with open(path, encoding="utf-8") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and v:
                    values[k] = v
    except OSError:
        pass
    return values


def _build_routes() -> list[ProviderRoute]:
    routes: list[ProviderRoute] = []
    etc_env = _load_etc_env(os.getenv("INTEGRATIONS_ENV_PATH", "/etc/huseynovlar/config.env"))

    def _get(env_name: str, default: str = "") -> str:
        return (etc_env.get(env_name) or os.getenv(env_name, "") or default).strip()

    def add(
        name: str,
        env_key: str,
        default_url: str,
        url_env: str,
        default_model: str,
        model_env: str,
        kind: str = "openai",
    ):
        key = _get(env_key)
        if not key:
            return
        url = _get(url_env, default_url).rstrip("/")
        model = _get(model_env, default_model) or default_model
        routes.append(ProviderRoute(name=name, base_url=url, api_key=key, default_model=model, kind=kind))

    # Priority order: Groq, Gemini, OpenRouter (:free auto), NVIDIA NIM, OrcaRouter, Cerebras, DeepSeek
    add(
        "groq",
        "GROQ_API_KEY",
        "https://api.groq.com/openai/v1",
        "GROQ_BASE_URL",
        "llama-3.3-70b-versatile",
        "GROQ_MODEL",
    )
    raw_gemini_model = _get("GOOGLE_AI_DEFAULT_MODEL", "gemini-2.5-flash")
    # Guard against legacy non-existent model names (e.g. gemini-3.8-flash)
    if raw_gemini_model.startswith("gemini-3.") or not raw_gemini_model:
        raw_gemini_model = "gemini-2.5-flash"
    gemini_key = _get("GOOGLE_AI_API_KEY") or _get("GEMINI_API_KEY")
    if gemini_key:
        routes.append(
            ProviderRoute(
                name="gemini",
                base_url=_get(
                    "GEMINI_OPENAI_BASE_URL",
                    "https://generativelanguage.googleapis.com/v1beta/openai",
                ).rstrip("/"),
                api_key=gemini_key,
                default_model=raw_gemini_model,
            )
        )
    add(
        "openrouter",
        "OPENROUTER_API_KEY",
        "https://openrouter.ai/api/v1",
        "OPENROUTER_BASE_URL",
        "openrouter/free",
        "OPENROUTER_MODEL",
    )
    add(
        "nvidia-nim",
        "NVIDIA_NIM_API_KEY",
        "https://integrate.api.nvidia.com/v1",
        "NVIDIA_NIM_BASE_URL",
        "meta/llama-3.3-70b-instruct",
        "NVIDIA_NIM_MODEL",
    )
    add(
        "orcarouter",
        "ORCAROUTER_API_KEY",
        "https://api.orcarouter.com/v1",
        "ORCAROUTER_BASE_URL",
        "qwen/qwen3-235b-a22b",
        "ORCAROUTER_MODEL",
    )
    add(
        "cerebras",
        "CEREBRAS_API_KEY",
        "https://api.cerebras.ai/v1",
        "CEREBRAS_BASE_URL",
        "qwen-3-32b",
        "CEREBRAS_MODEL",
    )
    add(
        "deepseek",
        "DEEPSEEK_API_KEY",
        "https://api.deepseek.com/v1",
        "DEEPSEEK_BASE_URL",
        "deepseek-chat",
        "DEEPSEEK_MODEL",
    )
    add(
        "custom-llm",
        "LLM_API_KEY",
        "https://openrouter.ai/api/v1",
        "LLM_BASE_URL",
        "openrouter/free",
        "LLM_MODEL",
    )
    return routes


def _clean_chat_payload(payload: dict[str, Any], model: str, stream: bool) -> dict[str, Any]:
    out: dict[str, Any] = {
        "model": model,
        "messages": payload.get("messages") or [],
        "stream": stream,
    }
    if payload.get("temperature") is not None:
        out["temperature"] = payload["temperature"]
    if payload.get("max_tokens") is not None:
        out["max_tokens"] = payload["max_tokens"]
    return out


def _check_auth(authorization: str | None) -> None:
    expected = os.getenv("FREELLMAPI_API_KEY", "").strip()
    if not expected:
        return
    token = (authorization or "").replace("Bearer ", "", 1).strip()
    if token != expected:
        raise HTTPException(status_code=401, detail="Invalid FreeLLMAPI key")


@app.get("/health")
async def health() -> dict[str, Any]:
    routes = _build_routes()
    return {
        "status": "ok",
        "providers_configured": [r.name for r in routes],
        "models": {r.name: r.default_model for r in routes},
        "count": len(routes),
    }


@app.get("/v1/models")
async def list_models(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    _check_auth(authorization)
    routes = _build_routes()
    now = int(time.time())
    data = [
        {"id": "auto", "object": "model", "created": now, "owned_by": "huseynovlar-freellmapi"},
        *[
            {"id": f"{r.name}:{r.default_model}", "object": "model", "created": now, "owned_by": r.name}
            for r in routes
        ],
    ]
    return {"object": "list", "data": data}


def _select_routes(requested_model: str, routes: list[ProviderRoute]) -> list[ProviderRoute]:
    if not requested_model or requested_model == "auto":
        return routes
    if ":" in requested_model:
        prefix = requested_model.split(":", 1)[0].lower()
        preferred = [r for r in routes if r.name == prefix]
        rest = [r for r in routes if r.name != prefix]
        return preferred + rest
    return routes


def _resolve_model_for_route(requested_model: str, route: ProviderRoute) -> str:
    if not requested_model or requested_model == "auto":
        return route.default_model
    if requested_model.startswith(f"{route.name}:"):
        return requested_model.split(":", 1)[1] or route.default_model
    return route.default_model


async def _stream_failover(payload: dict[str, Any], routes: list[ProviderRoute]) -> AsyncIterator[bytes]:
    errors: list[str] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10.0, read=60.0, write=15.0, pool=10.0)) as client:
        for route in routes:
            model_name = _resolve_model_for_route(str(payload.get("model") or "auto"), route)
            req_body = _clean_chat_payload(payload, model=model_name, stream=True)
            headers = {
                "Authorization": f"Bearer {route.api_key}",
                "Content-Type": "application/json",
            }
            if route.name == "openrouter":
                headers["HTTP-Referer"] = "https://terminal.huseynovlar.org"
                headers["X-Title"] = "Huseynovlar Terminal"
            try:
                async with client.stream(
                    "POST",
                    f"{route.base_url}/chat/completions",
                    json=req_body,
                    headers=headers,
                ) as resp:
                    if resp.status_code >= 400:
                        body_txt = (await resp.aread()).decode("utf-8", errors="ignore")[:160]
                        errors.append(f"{route.name}({model_name}) HTTP {resp.status_code}: {body_txt}")
                        continue
                    async for chunk in resp.aiter_bytes():
                        if chunk:
                            yield chunk
                    return
            except (httpx.HTTPError, ValueError, RuntimeError, OSError) as exc:
                errors.append(f"{route.name} error: {exc}")
                continue

    summary = " | ".join(errors) if errors else "No LLM providers configured in /etc/huseynovlar/config.env"
    err_chunk = {
        "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": "freellmapi-fallback",
        "choices": [
            {
                "index": 0,
                "delta": {
                    "content": (
                        f"• AI-шлюз временно недоступен ({summary[:450]}). "
                        "Проверьте ключи провайдеров в /etc/huseynovlar/config.env."
                    )
                },
                "finish_reason": "stop",
            }
        ],
    }
    yield f"data: {json.dumps(err_chunk, ensure_ascii=False)}\n\n".encode()
    yield b"data: [DONE]\n\n"


@app.post("/v1/chat/completions")
async def chat_completions(request: Request, authorization: str | None = Header(default=None)):
    _check_auth(authorization)
    payload = await request.json()
    routes = _select_routes(str(payload.get("model") or "auto"), _build_routes())

    if payload.get("stream"):
        return StreamingResponse(_stream_failover(payload, routes), media_type="text/event-stream")

    errors: list[str] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=10.0, read=60.0, write=15.0, pool=10.0)) as client:
        for route in routes:
            model_name = _resolve_model_for_route(str(payload.get("model") or "auto"), route)
            req_body = _clean_chat_payload(payload, model=model_name, stream=False)
            headers = {
                "Authorization": f"Bearer {route.api_key}",
                "Content-Type": "application/json",
            }
            if route.name == "openrouter":
                headers["HTTP-Referer"] = "https://terminal.huseynovlar.org"
                headers["X-Title"] = "Huseynovlar Terminal"
            try:
                resp = await client.post(f"{route.base_url}/chat/completions", json=req_body, headers=headers)
                if resp.status_code >= 400:
                    errors.append(f"{route.name}({model_name}) HTTP {resp.status_code}: {resp.text[:160]}")
                    continue
                data = resp.json()
                return JSONResponse(
                    status_code=200,
                    content=data,
                    headers={"X-FreeLLMAPI-Provider": route.name, "X-FreeLLMAPI-Model": model_name},
                )
            except (httpx.HTTPError, ValueError, RuntimeError, OSError) as exc:
                errors.append(f"{route.name} error: {exc}")
                continue

    detail = " | ".join(errors) if errors else "No LLM providers configured in /etc/huseynovlar/config.env"
    raise HTTPException(status_code=503, detail=detail[:600])
