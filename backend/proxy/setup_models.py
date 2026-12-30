"""Downloads the NLLB-200 translation model once. After that, translation works offline.

  cd backend/proxy
  python3 -m venv venv
  venv/bin/pip install -r requirements.txt
  venv/bin/python setup_models.py

It is facebook/nllb-200-distilled-600M converted to int8 for CTranslate2: 630 MB instead
of 2.4 GB, with no need for PyTorch. The model's licence (CC-BY-NC 4.0) does not allow
commercial use.
"""

import hashlib
import sys
import urllib.request
from pathlib import Path

# A fixed revision, so an upload to the repository cannot change what is installed.
SOURCE = (
  "https://huggingface.co/JustFrederik/nllb-200-distilled-600M-ct2-int8/resolve/"
  "302d78f00e6fdb50a1064059df7c392b735e9d05/"
)
FILES = {
  "config.json": "0c2f6fa2057c7264d052fb4a62ba3476eeae70487acddfa8e779a53a00cbf44c",
  "shared_vocabulary.txt": "a132a83330f45514c2476eb81d1d69b3c41762264d16ce0a7ea982e5d6c728e5",
  "sentencepiece.bpe.model": "14bb8dfb35c0ffdea7bc01e56cea38b9e3d5efcdcb9c251d6b40538e1aab555a",
  "model.bin": "ed1beaf75134de7505315a5223162f56acff397eff6b50638a500d3936fe707b",
}
DEFAULT_TARGET = Path(__file__).resolve().parent / "models" / "nllb-200-distilled-600M"


def digest(path: Path) -> str:
  sha256 = hashlib.sha256()
  with path.open("rb") as file:
    while chunk := file.read(1 << 20):
      sha256.update(chunk)
  return sha256.hexdigest()


def download(target: Path) -> None:
  target.mkdir(parents=True, exist_ok=True)
  for name, expected in FILES.items():
    path = target / name
    if path.exists() and digest(path) == expected:
      print(f"{name}: already here")
      continue
    # Renamed only when complete, so a cut download is never mistaken for the model.
    part = path.with_name(name + ".part")
    with urllib.request.urlopen(SOURCE + name, timeout=60) as response, part.open("wb") as file:
      total = int(response.headers.get("Content-Length", 0))
      done = 0
      while chunk := response.read(1 << 20):
        file.write(chunk)
        done += len(chunk)
        if total and sys.stdout.isatty():
          print(f"\r{name}: {done * 100 // total}%", end="", flush=True)
    if digest(part) != expected:
      part.unlink()
      raise SystemExit(f"{name}: the download is damaged. Run this again.")
    part.replace(path)
    print(f"\r{name}: done ")


if __name__ == "__main__":
  target = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_TARGET
  download(target)
  print(f"NLLB-200 is ready in {target}")
