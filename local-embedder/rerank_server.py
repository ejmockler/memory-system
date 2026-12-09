#!/usr/bin/env python3
# rerank_server.py — persistent local cross-encoder reranker for memory-system
# recall Layer-3. Mirrors embed_server.py (ThreadingHTTPServer + a single GPU
# _LOCK + /health + a NaN/inf-scrubbed JSON wire) but holds a Qwen3-Reranker
# instead of the embedding model.
#
# WHY: recall.js Layer-3 was a DEAD Gemini-Flash call — with no GEMINI_API_KEY
# every query degraded (degraded_recall_layer3=true) to a final_score sort. This
# server is the LOCAL, unmetered, private replacement: the operator's content
# never leaves the machine, and there is no per-key quota.
#
# Protocol (JSON over HTTP):
#   POST /rerank  {"query": str, "documents": [str, ...], "instruction"?: str}
#                 -> {"scores": [float, ...]}  (one P(relevant) per document,
#                    same order as input; higher = more relevant)
#   GET  /health  -> {"ok": true, "model": "...", "device": "mps|cuda|cpu"}
#
# SCORING: Qwen3-Reranker is a causal LM used as a yes/no relevance judge. We
# format the canonical Qwen3-Reranker chat prompt (system + instruction + query
# + document) ending right before the assistant's yes/no token, then read the
# logits at that final position and take softmax over the "yes"/"no" token ids.
# score = P("yes"). This is the documented Qwen3-Reranker usage; it gives a
# calibrated [0,1] relevance probability, not a raw logit.
#
# OFFLINE NOTE: the Qwen3-Reranker weights must be present in the HF cache. If
# they are not (the model could not be downloaded), this server fails fast at
# startup and recall.js stays on its safe degrade-to-final_score path: a server
# that is down is a network failure to local-reranker-client.js, which rerank.js
# classifies "network" and degrades reorder-only. As of 2026-07-31 the
# LOCAL_RERANKER_ENABLED CAP ships TRUE, so this server IS the default Layer-3
# backend; env LOCAL_RERANKER_ENABLED=0 forces recall back onto the gemini path.

import json, os, select, socket, time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

MODEL_ID = os.environ.get("RERANK_MODEL", "Qwen/Qwen3-Reranker-0.6B")
MODEL_VERSION = os.environ.get("RERANK_MODEL_VERSION", "qwen3-reranker-0.6b")
HOST = os.environ.get("RERANK_HOST", "127.0.0.1")
PORT = int(os.environ.get("RERANK_PORT", "8360"))
MAX_LEN = int(os.environ.get("RERANK_MAX_TOKENS", "2048"))
# Longest a request may wait for the GPU lock before it is refused with 503
# deadline_exceeded. The node client tightens it per request with the
# X-Rerank-Deadline-Ms header (its own abort budget), so work the caller has
# already given up on never reaches the GPU. Mirrors embed_server.py.
REQUEST_DEADLINE_MS = int(os.environ.get("RERANK_REQUEST_DEADLINE_MS", "15000"))
# Weights precision: "fp16" (default) or "fp32".
DTYPE = os.environ.get("RERANK_DTYPE", "fp16").strip().lower()
# Documents per forward pass (0 = all documents of a request in one pass).
# DEFAULT 1, measured 2026-11-30 on production-shaped requests (15 documents,
# short query), 2250 scores per arm, each request scored three times:
#   fp16, one padded batch : 27 scores off by > 0.05 (worst 0.985), p50 529 ms
#   fp32, one padded batch :  0 off, p50 956 ms, 12 GB footprint
#   fp16, one per pass     :  0 off, p50 673 ms, 3.8 GB; within 0.003 of fp32
# A padded fp16 batch on MPS intermittently returns a finite but wrong score
# for a row; nothing downstream can detect it. Without padding it does not
# happen, so one document per pass is the correctness fix, not a tuning choice.
BATCH_SIZE = int(os.environ.get("RERANK_BATCH_SIZE", "1"))
# After a request, when the MPS driver holds more than this many MB, release
# cached buffers with torch.mps.empty_cache() (0 = never). Safe ONLY because
# passes are unpadded: with padded batches the release made wrong scores about
# 10x more frequent. rerank-watchdog remains the backstop.
MPS_CACHE_CEILING_MB = int(os.environ.get("RERANK_MPS_CACHE_CEILING_MB", "4096"))
_SKIPPED_DEADLINE = 0   # refused: waited past the deadline for the GPU lock
_SKIPPED_GONE = 0       # skipped: client hung up before its turn on the GPU
DEFAULT_INSTRUCTION = (
    "Given a memory-recall query, judge whether the candidate memory is "
    "relevant to answering it."
)


# MODEL / DEVICE: RERANK_MODEL (above) picks the model id; RERANK_DEVICE picks
# the torch device (unset = auto-detect: mps, then cuda, then cpu). dtype is
# fp16 on mps/cuda and fp32 on cpu.
def _resolve_device(requested):
    """The RERANK_DEVICE request if set, else the best available backend
    (mps, then cuda, then cpu)."""
    if requested:
        return requested
    if torch.backends.mps.is_available():
        return "mps"
    if torch.cuda.is_available():
        return "cuda"
    return "cpu"


_DEVICE = _resolve_device(os.environ.get("RERANK_DEVICE", "").strip().lower())
# fp16 on a GPU backend (the production tier); fp32 on CPU.
_HALF = _DEVICE.startswith(("mps", "cuda")) and DTYPE != "fp32"
_DTYPE = torch.float16 if _HALF else torch.float32

print(f"rerank_server: loading {MODEL_ID} ({'fp16' if _HALF else 'fp32'}, {_DEVICE}) ...",
      flush=True)
_t0 = time.time()
_TOK = AutoTokenizer.from_pretrained(MODEL_ID, padding_side="left")
_MODEL = AutoModelForCausalLM.from_pretrained(
    MODEL_ID, torch_dtype=_DTYPE
).to(_DEVICE).eval()
# The yes/no token ids the reranker decides between.
_YES_ID = _TOK.convert_tokens_to_ids("yes")
_NO_ID = _TOK.convert_tokens_to_ids("no")
# Qwen3-Reranker canonical prompt scaffold.
_PREFIX = (
    "<|im_start|>system\nJudge whether the Document meets the requirements "
    "based on the Query and the Instruct provided. Note that the answer can "
    'only be "yes" or "no".<|im_end|>\n<|im_start|>user\n'
)
_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
_LOCK = threading.Lock()
print(f"rerank_server: ready in {time.time()-_t0:.1f}s | yes={_YES_ID} no={_NO_ID} | "
      f"listening http://{HOST}:{PORT}", flush=True)


def _format(query, doc, instruction):
    return (
        f"{_PREFIX}<Instruct>: {instruction}\n<Query>: {query}\n"
        f"<Document>: {doc}{_SUFFIX}"
    )


def _score(query, documents, instruction):
    # Returns P(yes) per document, BATCH_SIZE documents per forward pass.
    prompts = [_format(query, d, instruction) for d in documents]
    # Caller MUST hold _LOCK (do_POST acquires it with a deadline).
    step = BATCH_SIZE if BATCH_SIZE > 0 else len(prompts)
    parts = []
    for k in range(0, len(prompts), step):
        enc = _TOK(prompts[k:k + step], return_tensors="pt", padding=True,
                   truncation=True, max_length=MAX_LEN).to(_DEVICE)
        with torch.no_grad():
            logits = _MODEL(**enc).logits[:, -1, :]  # last-position logits
        pair = logits[:, [_NO_ID, _YES_ID]].float()
        probs = torch.softmax(pair, dim=1)[:, 1]  # P(yes)
        parts.append(probs.detach().cpu().numpy())
        del enc, logits, pair, probs
    scores = np.concatenate(parts)
    if MPS_CACHE_CEILING_MB > 0:
        try:
            if torch.mps.driver_allocated_memory() > MPS_CACHE_CEILING_MB << 20:
                torch.mps.empty_cache()
        except Exception:
            pass
    # NaN/inf guard (mirror embed_server): a degenerate row must never emit the
    # literal "NaN" token that crashes the Node client's res.json().
    scores = np.nan_to_num(scores, nan=0.0, posinf=1.0, neginf=0.0)
    return [float(s) for s in scores]


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj, allow_nan=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass

    def _client_gone(self):
        """Best-effort disconnect probe (same as embed_server.py): the client
        has already sent its whole request, so a readable socket whose MSG_PEEK
        recv returns b"" is a closed peer. Any probe error counts as gone."""
        try:
            r, _, _ = select.select([self.connection], [], [], 0)
            if not r:
                return False
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except (OSError, ValueError):
            return True

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True, "model": MODEL_ID,
                             "model_version": MODEL_VERSION, "device": _DEVICE,
                             "dtype": "fp16" if _HALF else "fp32", "batch_size": BATCH_SIZE,
                             "skipped_deadline": _SKIPPED_DEADLINE,
                             "skipped_client_gone": _SKIPPED_GONE})
        else:
            self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        if self.path != "/rerank":
            self._send(404, {"ok": False, "error": "not_found"})
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(n) or b"{}")
        except Exception as e:
            self._send(400, {"ok": False, "error": f"bad_json:{e}"})
            return
        query = req.get("query")
        documents = req.get("documents")
        instruction = req.get("instruction") or DEFAULT_INSTRUCTION
        if not isinstance(query, str) or not query:
            self._send(400, {"ok": False, "error": "query_must_be_nonempty_string"})
            return
        if not isinstance(documents, list) or not all(isinstance(d, str) for d in documents):
            self._send(400, {"ok": False, "error": "documents_must_be_string_list"})
            return
        if len(documents) == 0:
            self._send(200, {"scores": [], "model_version": MODEL_VERSION})
            return
        global _SKIPPED_DEADLINE, _SKIPPED_GONE
        # Deadline: server default, tightened by a valid client header.
        budget_ms = REQUEST_DEADLINE_MS
        hdr = self.headers.get("X-Rerank-Deadline-Ms")
        if hdr is not None:
            try:
                h = int(hdr.strip())
                if h > 0:
                    budget_ms = min(budget_ms, h)
            except ValueError:
                pass  # invalid header -> server default
        deadline = time.monotonic() + budget_ms / 1000.0
        # Wait for the GPU in slices so the deadline is honored while queued.
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                _SKIPPED_DEADLINE += 1
                self._send(503, {"ok": False, "error": "deadline_exceeded"})
                return
            if _LOCK.acquire(timeout=min(0.05, remaining)):
                break
        try:
            # Holding the lock: abandoned work must never reach the GPU. The
            # caller timing out used to leave its pass running under the lock,
            # so the next recall queued behind work nobody was waiting for.
            if self._client_gone():
                _SKIPPED_GONE += 1
                return
            t = time.time()
            scores = _score(query, documents, instruction)
            dt = time.time() - t
        except Exception as e:
            self._send(500, {"ok": False, "error": f"rerank_failed:{e}"})
            return
        finally:
            _LOCK.release()
        self._send(200, {"scores": scores, "model_version": MODEL_VERSION,
                         "count": len(scores),
                         "elapsed_ms": round(dt * 1000, 1)})


def main():
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        srv.shutdown()


if __name__ == "__main__":
    main()
