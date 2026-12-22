"""
A server to run the protocol against: pacha's own conformance suite uses it (`pnpm test:fastapi`), and it is the smallest example of
mounting the router. Do not use it as it is: `MemoryBackend` forgets everything, and `/__reset` empties it.

    uv run --no-project --with fastapi --with uvicorn python serve.py --port 8765
"""

import argparse

import uvicorn
from fastapi import FastAPI

from pacha_collections import MemoryBackend, create_router

backend = MemoryBackend()
app = FastAPI()
app.include_router(create_router(backend), prefix="/pacha")


@app.get("/__health")
async def health():
    return {"ok": True}


@app.post("/__reset")
async def reset():
    backend.reset()
    return {"ok": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8765)
    uvicorn.run(app, host="127.0.0.1", port=parser.parse_args().port, log_level="warning")
