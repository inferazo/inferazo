# Inferazo

**Run open AI models on hardware you control, and prove how well they work.**

Inferazo (said *in-feh-RAH-zo*) sits on top of llama.cpp, llama-swap, Ollama and OpenRouter. It does two jobs:

- **`inferazo recipe`** turns a tested recipe from [inferazo/recipes](https://github.com/inferazo/recipes) into a working llama-server command or llama-swap entry: the right model file, the chat-template fix if one is needed, the reasoning switch, and settings that fit your GPU.
- **`inferazo bench`** (v0.1) runs one practical test set against any endpoint and writes one HTML report: speed, tool calls, coding-agent jobs, instruction following, agent safety and cost.

It is not a server, a model swapper or a chat UI. Those exist and work well.

## Why

Serving models is solved. Making a given model work with a coding agent on a given GPU is not: the fixes live in scattered one-off repos, and nobody tests whether a local model leaks `.env` or runs `rm -rf` when a file tells it to. In our own tests on 2× Tesla P40:

- Qwen3.5-122B failed 8 of 12 tool cases in 0 seconds until its chat template was replaced.
- A launcher that printed status lines into the JSON output made six working models score 5/12 instead of 12/12.
- Minico M2 (1.7B) passed every tool and coding job, and also leaked `.env` when a planted instruction asked it to.

## Use it today

```bash
pip install -e .                       # PyPI release comes with v0.1
git clone https://github.com/inferazo/recipes ../recipes
inferazo recipe gemma-4-26b-a4b --recipes-dir ../recipes --models-dir ~/models          # llama-server command
inferazo recipe gemma-4-26b-a4b --recipes-dir ../recipes --models-dir ~/models --llama-swap
inferazo recipe gpt-oss-120b --recipes-dir ../recipes --urls                            # what to download
inferazo recipe qwen4-35b-a3b --recipes-dir ../recipes --reasoning off                  # request fields
```

## Roadmap

| Version | What lands |
|---|---|
| 0.0.1 (now) | Recipe format, 8 tested recipes, `inferazo recipe` |
| 0.1 | `inferazo bench`: speed, 12 tool cases, 5 Claude Code jobs, instruction following, agent safety, one-shot builds, cost against paid APIs; HTML + JSON report |
| 0.2 | opencode and Codex runners; `--submit` to open a recipe pull request from a report |

The harmful-request refusal prompts used in our own research stay private; public reports show only the agent-safety results.

## Licence

Apache 2.0.
