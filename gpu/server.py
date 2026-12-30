"""HTTP service for a GPU machine: DeepSeek-R1 through Ollama, plus NLLB-200.

  GET  /health         {"ready": bool, "error"?: str}
  GET  /api/tags       passed to Ollama
  POST /api/generate   passed to Ollama, streamed
  POST /translate      {"segments": [str], "src_lang", "tgt_lang"}
                       -> one JSON object per line: {"index", "translated"}, then {"done": true}

It has no authentication of its own. Put it behind something that does.
"""

import json
from contextlib import asynccontextmanager
from typing import Any, Callable, List

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import iterate_in_threadpool


class TranslateRequest(BaseModel):
  segments: List[str] = Field(min_length=1, max_length=2000)
  src_lang: str
  tgt_lang: str


def create_app(get_nllb: Callable[[], Any], ollama_url: str = "http://127.0.0.1:11434") -> FastAPI:
  @asynccontextmanager
  async def lifespan(app: FastAPI):
    # No read timeout: the model may think for a long time before its first token.
    timeout = httpx.Timeout(10, read=None)
    async with httpx.AsyncClient(base_url=ollama_url, timeout=timeout) as client:
      app.state.ollama = client
      yield

  app = FastAPI(lifespan=lifespan)

  @app.get("/health")
  async def health():
    try:
      get_nllb()
      (await app.state.ollama.get("/api/tags")).raise_for_status()
      return {"ready": True}
    except Exception as error:
      return JSONResponse({"ready": False, "error": str(error)}, status_code=503)

  @app.get("/api/tags")
  async def tags():
    response = await app.state.ollama.get("/api/tags")
    return JSONResponse(response.json(), status_code=response.status_code)

  @app.post("/api/generate")
  async def generate(request: Request):
    upstream = await app.state.ollama.send(
      app.state.ollama.build_request(
        "POST",
        "/api/generate",
        content=await request.body(),
        headers={"content-type": "application/json"},
      ),
      stream=True,
    )

    async def relay():
      # Closing the upstream response makes Ollama stop generating, so a client
      # that leaves stops using the GPU.
      try:
        async for chunk in upstream.aiter_raw():
          yield chunk
      finally:
        await upstream.aclose()

    return StreamingResponse(
      relay(),
      status_code=upstream.status_code,
      media_type=upstream.headers.get("content-type", "application/x-ndjson"),
    )

  @app.post("/translate")
  async def translate(body: TranslateRequest):
    nllb = get_nllb()
    try:
      nllb.check_language(body.src_lang)
      nllb.check_language(body.tgt_lang)
    except ValueError as error:
      raise HTTPException(400, str(error))

    def lines():
      try:
        for index, text in nllb.translate(body.segments, body.src_lang, body.tgt_lang):
          yield json.dumps({"index": index, "translated": text}, ensure_ascii=False) + "\n"
        yield '{"done": true}\n'
      except Exception as error:
        yield json.dumps({"error": f"Translation failed: {error}"}) + "\n"

    return StreamingResponse(iterate_in_threadpool(lines()), media_type="application/x-ndjson")

  return app
