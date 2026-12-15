"""Load a recipe and turn it into a llama-server command or a llama-swap config entry."""
from __future__ import annotations

import json
import os
import shlex
import urllib.error
import urllib.request
from pathlib import Path

import yaml

RAW = "https://raw.githubusercontent.com/inferazo/recipes/main/{path}"


def load(recipe_id: str, recipes_dir: str | None = None) -> dict:
    """Read recipes/<id>.yaml from a local checkout, or from GitHub when no directory is given."""
    recipes_dir = recipes_dir or os.environ.get("INFERAZO_RECIPES")
    if recipes_dir:
        path = Path(recipes_dir) / "recipes" / f"{recipe_id}.yaml"
        if not path.is_file():
            known = sorted(p.stem for p in (Path(recipes_dir) / "recipes").glob("*.yaml"))
            raise LookupError(f"no recipe called {recipe_id!r} in {recipes_dir}"
                              + (f". Available: {', '.join(known)}" if known else ""))
        text = path.read_text()
    else:
        try:
            with urllib.request.urlopen(RAW.format(path=f"recipes/{recipe_id}.yaml"), timeout=20) as r:
                text = r.read().decode()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise LookupError(f"no recipe called {recipe_id!r} at github.com/inferazo/recipes") from None
            raise
    recipe = yaml.safe_load(text)
    if False in recipe.get("reasoning", {}):
        raise ValueError(f"{recipe_id}: write \"off\": with quotes, or YAML reads the key as false")
    return recipe


def server_args(recipe: dict, models_dir: str = ".", port: int = 8080,
                template_dir: str | None = None) -> list[str]:
    """llama-server arguments: model, vision projector, template fix, then the recipe's own args."""
    g = recipe["gguf"]
    args = ["llama-server", "-m", str(Path(models_dir) / g["files"][0])]
    if g.get("mmproj"):
        args += ["--mmproj", str(Path(models_dir) / g["mmproj"])]
    if recipe.get("template"):
        args += ["--chat-template-file", str(Path(template_dir or ".") / recipe["template"])]
    args += list(recipe["fits"].get("args", []))
    args += ["--alias", recipe["id"], "--port", str(port)]
    return args


def download_urls(recipe: dict) -> list[str]:
    g = recipe["gguf"]
    files = list(g["files"]) + ([g["mmproj"]] if g.get("mmproj") else [])
    return [f"https://huggingface.co/{g['repo']}/resolve/main/{f}" for f in files]


def reasoning_body(recipe: dict, level: str) -> dict:
    """Extra request fields for an OpenAI-style chat request at a reasoning level (off, low, high)."""
    levels = recipe.get("reasoning", {})
    if level not in levels:
        raise KeyError(f"{recipe['id']} has no '{level}' level; it has {sorted(levels)}")
    switch = levels[level]
    if switch is None:
        raise KeyError(f"{recipe['id']} cannot do reasoning '{level}'")
    body = {}
    if "chat_template_kwargs" in switch:
        body["chat_template_kwargs"] = switch["chat_template_kwargs"]
    if "reasoning_effort" in switch:
        body["reasoning_effort"] = switch["reasoning_effort"]
    if "system" in switch:
        body["system_prefix"] = switch["system"]   # the bench adapter puts this at the top of the system message
    return body


def llama_swap_entry(recipe: dict, models_dir: str, template_dir: str | None = None) -> str:
    cmd = server_args(recipe, models_dir, port=0, template_dir=template_dir)
    cmd = [a if a != "0" else "${PORT}" for a in cmd]
    entry = {"models": {recipe["id"]: {"cmd": " ".join(shlex.quote(a) if a != "${PORT}" else a for a in cmd)}}}
    return yaml.safe_dump(entry, sort_keys=False)


def summary(recipe: dict) -> str:
    v = recipe["verified"]
    return json.dumps({"id": recipe["id"], "gpu": recipe["fits"]["gpu"], "tok_s": v.get("tok_s"),
                       "tools": v.get("tools"), "claude_code": v.get("claude_code"), "date": str(v["date"])})
