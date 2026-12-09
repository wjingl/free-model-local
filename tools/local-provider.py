"""可选的本地超轻量 provider（OpenAI 兼容），用于离线指令扩写。

用法：
  LOCAL_MODEL_DIR=... LOCAL_PORT=18910 python tools/local-provider.py
仅依赖本机 Python + transformers + torch；不联网（local_files_only=True）。
"""
import argparse
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=int(os.environ.get("LOCAL_PORT", "18910")))
parser.add_argument("--model-dir", default=os.environ.get("LOCAL_MODEL_DIR",
                                                          ""))
parser.add_argument("--model-id", default=os.environ.get("LOCAL_MODEL_ID", "qwen2.5-0.5b-instruct-local"))
parser.add_argument("--max-new-tokens", type=int, default=int(os.environ.get("LOCAL_MAX_NEW_TOKENS", "128")))
args, _unknown = parser.parse_known_args()

MODEL_DIR = args.model_dir
MODEL_ID = args.model_id
PORT = args.port
MAX_NEW = args.max_new_tokens
CONTEXT_WINDOW = int(os.environ.get("LOCAL_CONTEXT_WINDOW", "32768"))

started = time.time()
tokenizer = AutoTokenizer.from_pretrained(MODEL_DIR, local_files_only=True)
model = AutoModelForCausalLM.from_pretrained(MODEL_DIR, dtype=torch.float32, local_files_only=True)
model.eval()
startup_ms = int((time.time() - started) * 1000)
lock = threading.Lock()
metrics = {"startupMs": startup_ms, "requests": 0, "lastInferenceMs": None, "modelDir": MODEL_DIR, "modelId": MODEL_ID}


def generate(messages, max_new_tokens):
    prompt = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    inputs = tokenizer(prompt, return_tensors="pt")
    with lock:
        begin = time.time()
        with torch.no_grad():
            output = model.generate(
                **inputs,
                max_new_tokens=max_new_tokens,
                do_sample=False,
                pad_token_id=tokenizer.eos_token_id,
            )
        ms = int((time.time() - begin) * 1000)
    prompt_tokens = int(inputs["input_ids"].shape[1])
    generated = output[0][prompt_tokens:]
    text = tokenizer.decode(generated, skip_special_tokens=True).strip()
    metrics["requests"] += 1
    metrics["lastInferenceMs"] = ms
    return text, {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": int(generated.shape[0]),
        "total_tokens": int(output.shape[1]),
        "inferenceMs": ms,
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def do_GET(self):
        if self.path in ("/health", "/local/health"):
            return self.send_json(200, {"ok": True, "service": "local-provider", **metrics})
        if self.path == "/v1/models":
            return self.send_json(200, {
                "object": "list",
                "data": [{
                    "id": MODEL_ID, "object": "model", "owned_by": "local",
                    "capabilities": ["text"], "context_window": CONTEXT_WINDOW,
                }],
            })
        return self.send_json(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            return self.send_json(404, {"error": {"message": "not found"}})
        length = int(self.headers.get("Content-Length", "0"))
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception as error:
            return self.send_json(400, {"error": {"message": str(error)}})
        messages = body.get("messages") or [{"role": "user", "content": "hi"}]
        max_tokens = min(int(body.get("max_tokens") or MAX_NEW), 256)
        try:
            text, usage = generate(messages, max_tokens)
        except Exception as error:
            return self.send_json(500, {"error": {"message": str(error)}})
        return self.send_json(200, {
            "id": "chatcmpl-local-%d" % metrics["requests"],
            "object": "chat.completion",
            "created": int(time.time()),
            "model": body.get("model") or MODEL_ID,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": usage,
            "local": {"startupMs": startup_ms, "inferenceMs": usage["inferenceMs"]},
        })


if __name__ == "__main__":
    print("LOCAL_PROVIDER_READY " + json.dumps(
        {"ready": True, "startupMs": startup_ms, "port": PORT, "model": MODEL_ID, "modelDir": MODEL_DIR},
        ensure_ascii=False), flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
