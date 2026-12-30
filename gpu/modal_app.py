"""Runs the cloud models on a Modal GPU that exists only while it is needed.

  pip install modal && modal setup
  modal deploy gpu/modal_app.py
  modal workspace proxy-tokens create --name masterg

Then set REMOTE_GPU_URL, REMOTE_GPU_KEY and REMOTE_GPU_SECRET in backend/.env.
"""

import subprocess
import threading
import time
import urllib.request

import modal

CHAT_MODEL = "deepseek-r1:1.5b"  # Same as OLLAMA_CHAT_MODEL in backend/src/config/env.ts
NLLB_PATH = "/models/nllb"
OLLAMA = "http://127.0.0.1:11434"


def wait_for_ollama(seconds: int = 60) -> None:
  for _ in range(seconds * 10):
    try:
      urllib.request.urlopen(f"{OLLAMA}/api/version", timeout=1)
      return
    except OSError:
      time.sleep(0.1)
  raise RuntimeError("Ollama did not start")


def download_models() -> None:
  from pathlib import Path

  from setup_models import download

  download(Path(NLLB_PATH))
  server = subprocess.Popen(["ollama", "serve"])
  wait_for_ollama()
  subprocess.run(["ollama", "pull", CHAT_MODEL], check=True)
  server.terminate()
  server.wait()


# Both models are part of the image, so a cold start never downloads them.
image = (
  modal.Image.debian_slim(python_version="3.11")
  .apt_install("curl", "zstd", "pciutils")
  .run_commands("curl -fsSL https://ollama.com/install.sh | sh")
  # CTranslate2 needs the CUDA 12 libraries, which PyTorch would otherwise bring.
  .pip_install(
    "ctranslate2>=4.9", "sentencepiece>=0.2", "fastapi>=0.115", "httpx>=0.27",
    "nvidia-cublas-cu12", "nvidia-cudnn-cu12>=9",
  )
  .env({
    "OLLAMA_KEEP_ALIVE": "-1", "OLLAMA_CONTEXT_LENGTH": "8192",  # As OLLAMA_NUM_CTX in env.ts
    "OLLAMA_FLASH_ATTENTION": "1", "OLLAMA_NUM_PARALLEL": "4",
    "LD_LIBRARY_PATH": ":".join(
      f"/usr/local/lib/python3.11/site-packages/nvidia/{name}/lib" for name in ("cublas", "cudnn")
    ),
  })
  .add_local_file("backend/proxy/setup_models.py", "/root/setup_models.py", copy=True)
  .run_function(download_models)
  .add_local_file("backend/proxy/nllb_model.py", "/root/nllb_model.py")
  .add_local_file("gpu/server.py", "/root/server.py")
)

app = modal.App("masterg-gpu", image=image)


@app.cls(
  gpu="T4",
  cpu=2,
  memory=8192,
  max_containers=1,  # Cost ceiling: never more than one GPU.
  scaledown_window=120,  # Seconds kept warm after the last request.
  timeout=900,
  routing_region="ap-south",  # Mumbai. Can only be set on the first deployment.
)
@modal.concurrent(max_inputs=20)
class Gpu:
  @modal.enter()
  def start(self) -> None:
    from nllb_model import NLLB

    subprocess.Popen(["ollama", "serve"])

    def load_chat_model() -> None:
      wait_for_ollama()
      subprocess.run(["ollama", "run", CHAT_MODEL, ""], check=True)

    # Load both models at once: each spends most of its time reading from disk.
    chat = threading.Thread(target=load_chat_model)
    chat.start()
    self.nllb = NLLB(NLLB_PATH)
    chat.join()

  @modal.asgi_app(requires_proxy_auth=True)
  def web(self):
    from server import create_app

    return create_app(lambda: self.nllb, OLLAMA)
