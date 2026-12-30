# Copyright 2026 Memro (https://memro.co), subal@memro.co
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

"""Local FastEmbed server exposing the OpenAI embeddings wire format.

Use only for local retrieval experiments where API embeddings are unavailable
or intentionally out of scope. The caller must use the same model for every
arm being compared.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fastembed import TextEmbedding


MODEL = os.environ.get("FASTEMBED_MODEL", "sentence-transformers/all-MiniLM-L6-v2")
PORT = int(os.environ.get("LOCAL_EMBEDDING_PORT", "18091"))
embedder = TextEmbedding(model_name=MODEL)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/embeddings":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size <= 0 or size > 20_000_000:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(size))
            inputs = payload.get("input")
            if isinstance(inputs, str):
                inputs = [inputs]
            if not isinstance(inputs, list) or not all(isinstance(x, str) for x in inputs):
                self.send_error(400, "input must be a string or list of strings")
                return
            vectors = list(embedder.embed(inputs, batch_size=32, show_progress_bar=False))
            body = json.dumps({"data": [
                {"embedding": vector.tolist(), "index": index}
                for index, vector in enumerate(vectors)
            ]}).encode("utf-8")
        except Exception as exc:  # return a local-only diagnostic to the caller
            body = json.dumps({"error": str(exc)}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return


if __name__ == "__main__":
    print(f"FastEmbed {MODEL} listening on 127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
