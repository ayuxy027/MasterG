"""Keeps NLLB-200 loaded and translates requests from stdin, one JSON object per line.

  in   {"segments": ["..."], "src_lang": "eng_Latn", "tgt_lang": "hin_Deva"}
  out  {"success": true, "translated": ["..."]}  or  {"success": false, "error": "..."}

Started by backend/src/services/nllb.service.ts. Everything else goes to stderr.
"""

import json
import os
import sys
from pathlib import Path

# Never reach for the network. The model is already on disk.
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

DEFAULT_MODEL = Path(__file__).resolve().parent / "models" / "nllb-200-distilled-600M"


def main() -> None:
  # Libraries may print. Only replies may reach the real stdout.
  replies = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
  sys.stdout = sys.stderr

  from nllb_model import NLLB

  print("Loading NLLB-200...", flush=True)
  model = NLLB(os.environ.get("NLLB_MODEL_PATH") or str(DEFAULT_MODEL))
  print(f"NLLB-200 ready on {model.device}", flush=True)

  for line in sys.stdin:
    if not line.strip():
      continue
    try:
      request = json.loads(line)
      segments = request["segments"]
      translated = [""] * len(segments)
      for index, text in model.translate(segments, request["src_lang"], request["tgt_lang"]):
        translated[index] = text
      reply = {"success": True, "translated": translated}
    except Exception as error:
      reply = {"success": False, "error": f"Translation failed: {error}"}
    replies.write(json.dumps(reply, ensure_ascii=False) + "\n")
    replies.flush()


if __name__ == "__main__":
  main()
