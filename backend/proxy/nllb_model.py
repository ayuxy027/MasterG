"""NLLB-200 translation of a list of sentences, used by the local process and by the
cloud GPU service, so both give the same translations."""

import os
import threading
from typing import Iterator, List, Tuple

import ctranslate2  # type: ignore
import sentencepiece  # type: ignore

MAX_INPUT_TOKENS = 512
# The model has no token for these, and LLM-written lessons are full of them.
PLAIN = str.maketrans({
  "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201c": '"', "\u201d": '"', "\u201e": '"',
  "\u00ab": '"', "\u00bb": '"', "\u2013": "-", "\u2014": " - ",
})


class NLLB:
  def __init__(self, model_path: str):
    self.device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
    self.translator = ctranslate2.Translator(
      model_path,
      device=self.device,
      compute_type="int8_float16" if self.device == "cuda" else "int8",
      # One batch at a time on every real core. Hyperthreads make this slower.
      inter_threads=1,
      intra_threads=max(1, (os.cpu_count() or 8) // 2),
    )
    self.pieces = sentencepiece.SentencePieceProcessor(
      model_file=os.path.join(model_path, "sentencepiece.bpe.model")
    )
    with open(os.path.join(model_path, "shared_vocabulary.txt"), encoding="utf-8") as file:
      self.languages = {line.strip() for line in file if len(line) == 9 and line[3] == "_"}
    self.lock = threading.Lock()

  def check_language(self, code: str) -> None:
    if code not in self.languages:
      raise ValueError(f"Unknown language code: {code}")

  def batches(self, lengths: List[int]) -> Iterator[List[int]]:
    """Group similar lengths, so short sentences are not padded to long ones. The
    first sentence goes alone: it is what the reader is waiting for."""
    budget, limit = (8192, 64) if self.device == "cuda" else (1024, 16)
    if lengths:
      yield [0]
    batch: List[int] = []
    for index in sorted(range(1, len(lengths)), key=lengths.__getitem__):
      # Sorted, so the newest sentence is the longest in the batch.
      if batch and (len(batch) == limit or lengths[index] * (len(batch) + 1) > budget):
        yield batch
        batch = []
      batch.append(index)
    if batch:
      yield batch

  def translate(
    self, segments: List[str], src_lang: str, tgt_lang: str
  ) -> Iterator[Tuple[int, str]]:
    """Yield (index, translation) as each batch finishes, not in order."""
    self.check_language(src_lang)
    self.check_language(tgt_lang)
    sources = [
      [src_lang, *tokens[: MAX_INPUT_TOKENS - 2], "</s>"]
      for tokens in self.pieces.encode([text.translate(PLAIN) for text in segments], out_type=str)
    ]
    for batch in self.batches([len(tokens) for tokens in sources]):
      with self.lock:
        results = self.translator.translate_batch(
          [sources[index] for index in batch],
          target_prefix=[[tgt_lang]] * len(batch),
          # With 1 it is a little faster, but loses formula markers and agreement.
          beam_size=2,
          # Indic scripts take more tokens than English for the same sentence.
          max_decoding_length=min(1024, 32 + 3 * max(len(sources[index]) for index in batch)),
        )
      for index, result in zip(batch, results):
        # An unknown token would be shown to the reader as a double question mark.
        words = [token for token in result.hypotheses[0][1:] if token != "<unk>"]
        text = self.pieces.decode(words).strip()
        # A colon at the end often comes out as the look-alike Indic sign.
        if segments[index].rstrip().endswith(":") and text.endswith(("\u0903", "\u0b83")):
          text = text[:-1] + ":"
        yield index, text
