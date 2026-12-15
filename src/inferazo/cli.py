"""inferazo recipe <id> [--print | --llama-swap | --urls | --reasoning LEVEL]"""
from __future__ import annotations

import argparse
import json
import shlex
import sys

from . import __version__, recipe as rc


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="inferazo")
    p.add_argument("--version", action="version", version=__version__)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("recipe", help="turn a tested recipe into a server config")
    r.add_argument("id")
    r.add_argument("--recipes-dir", help="local checkout of inferazo/recipes (default: GitHub)")
    r.add_argument("--models-dir", default=".", help="where the GGUF files are")
    r.add_argument("--port", type=int, default=8080)
    out = r.add_mutually_exclusive_group()
    out.add_argument("--print", action="store_true", help="print the llama-server command (default)")
    out.add_argument("--llama-swap", action="store_true", help="print a llama-swap config entry")
    out.add_argument("--urls", action="store_true", help="print the download URLs")
    out.add_argument("--reasoning", choices=["off", "low", "high"], help="print the request fields for a reasoning level")
    out.add_argument("--summary", action="store_true", help="print the tested scores")
    sub.add_parser("bench", help="run the test set against an endpoint (coming in v0.1)")
    a = p.parse_args(argv)

    if a.cmd == "bench":
        print("inferazo bench arrives in v0.1. Until then see https://github.com/inferazo/inferazo#roadmap", file=sys.stderr)
        return 2
    try:
        rec = rc.load(a.id, a.recipes_dir)
    except (LookupError, OSError) as e:
        print(f"inferazo: {e}", file=sys.stderr)
        return 1
    tdir = a.recipes_dir
    if a.llama_swap:
        print(rc.llama_swap_entry(rec, a.models_dir, tdir), end="")
    elif a.urls:
        print("\n".join(rc.download_urls(rec)))
    elif a.reasoning:
        print(json.dumps(rc.reasoning_body(rec, a.reasoning)))
    elif a.summary:
        print(rc.summary(rec))
    else:
        print(" ".join(shlex.quote(x) for x in rc.server_args(rec, a.models_dir, a.port, tdir)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
