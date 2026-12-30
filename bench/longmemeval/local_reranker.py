# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Minimal local CPU cross-encoder endpoint used by retrieval experiments.

Model: Xenova/ms-marco-MiniLM-L-6-v2, quantized ONNX variant. It makes no
hosted inference calls; weights are downloaded from Hugging Face on first run.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from huggingface_hub import hf_hub_download
from tokenizers import Tokenizer


REPO = os.environ.get("CROSS_ENCODER_REPO", "Xenova/ms-marco-MiniLM-L-6-v2")
PORT = int(os.environ.get("LOCAL_RERANKER_PORT", "18092"))
tokenizer = Tokenizer.from_pretrained(REPO)
model_path = hf_hub_download(REPO, filename="onnx/model_quantized.onnx")
options = ort.SessionOptions()
options.intra_op_num_threads = max(1, int(os.environ.get("RERANK_CPU_THREADS", "2")))
session = ort.InferenceSession(model_path, sess_options=options, providers=["CPUExecutionProvider"])
input_names = {item.name for item in session.get_inputs()}


def score(query, documents):
    scores = []
    for document in documents:
        encoded = tokenizer.encode(query, document)
        inputs = {"input_ids": np.asarray([encoded.ids], dtype=np.int64)}
        if "attention_mask" in input_names:
            inputs["attention_mask"] = np.asarray([encoded.attention_mask], dtype=np.int64)
        if "token_type_ids" in input_names:
            inputs["token_type_ids"] = np.asarray([encoded.type_ids], dtype=np.int64)
        result = session.run(None, inputs)[0]
        scores.append(float(np.asarray(result).reshape(-1)[0]))
    return scores


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/rerank":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 2_000_000:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(size))
            query, documents = payload.get("query"), payload.get("documents")
            if (not isinstance(query, str) or not query or not isinstance(documents, list)
                    or len(documents) > 50 or not all(isinstance(item, str) for item in documents)):
                self.send_error(400, "query and up to 50 string documents are required")
                return
            body = json.dumps({"scores": score(query, documents)}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except Exception as exc:
            body = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def log_message(self, _format, *_args):
        return


if __name__ == "__main__":
    print(f"Local CPU reranker {REPO} listening on 127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
