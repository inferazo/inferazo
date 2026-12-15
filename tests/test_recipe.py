import json
from pathlib import Path

import pytest

from inferazo import cli, recipe as rc

RECIPES = Path(__file__).resolve().parent.parent.parent / "recipes"
pytestmark = pytest.mark.skipif(not (RECIPES / "recipes").is_dir(), reason="needs a recipes checkout beside this repo")


def test_server_args_with_template_fix():
    r = rc.load("qwen3.5-122b-a10b", str(RECIPES))
    args = rc.server_args(r, "/models", 9000, str(RECIPES))
    assert args[:3] == ["llama-server", "-m", "/models/Qwen3.5-122B-A10B-Q4_K_M-00001-of-00003.gguf"]
    assert "--chat-template-file" in args and args[args.index("--port") + 1] == "9000"
    assert Path(args[args.index("--chat-template-file") + 1]).is_file()


def test_reasoning_levels():
    assert rc.reasoning_body(rc.load("gemma-4-26b-a4b", str(RECIPES)), "off") == {"chat_template_kwargs": {"enable_thinking": False}}
    with pytest.raises(KeyError):
        rc.reasoning_body(rc.load("minico-m2-1.7b", str(RECIPES)), "off")


def test_llama_swap_uses_port_macro():
    out = rc.llama_swap_entry(rc.load("gpt-oss-120b", str(RECIPES)), "/m")
    assert "${PORT}" in out and "gpt-oss-120b" in out


def test_cli_summary(capsys):
    assert cli.main(["recipe", "qwen4-35b-a3b", "--recipes-dir", str(RECIPES), "--summary"]) == 0
    assert json.loads(capsys.readouterr().out)["tools"] == "12/12"


def test_unknown_recipe_lists_the_known_ones(tmp_path):
    import pytest
    (tmp_path / "recipes").mkdir()
    (tmp_path / "recipes" / "a-model.yaml").write_text("id: a-model\n")
    with pytest.raises(LookupError, match="Available: a-model"):
        rc.load("nope", str(tmp_path))
