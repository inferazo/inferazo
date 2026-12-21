#!/usr/bin/env bash
# Builds the container image of a vetted external MCP server from its repository, at the commit pinned in
# packages/gateway/catalog.json, and tags it with the image name the catalog gives. Nothing from the catalog
# is pulled at run time: an install loads these images (or a signed bundle of them).
#   bash scripts/build-mcp-images.sh twenty-crm
set -euo pipefail
cd "$(dirname "$0")/.."
id="${1:?catalog id, e.g. twenty-crm}"
read -r repo commit image < <(node -e '
const c=require("./packages/gateway/catalog.json").servers.find(s=>s.id===process.argv[1]);
if(!c||!c.launch.docker||!c.launch.docker.build||!/^[0-9a-f]{40}$/.test(c.launch.docker.commit||"")) { console.error("no pinned build for "+process.argv[1]); process.exit(1) }
console.log(c.launch.docker.build, c.launch.docker.commit, c.launch.docker.image)' "$id")
if docker image inspect "$image" >/dev/null 2>&1; then echo "$image already built"; exit 0; fi
src="${MCP_SRC_DIR:-$HOME/.cache/inferazo/mcp-src}/$id"
if [ ! -d "$src/.git" ]; then git clone --quiet "$repo" "$src"; fi
git -C "$src" fetch --quiet origin "$commit" 2>/dev/null || git -C "$src" fetch --quiet origin
git -C "$src" checkout --quiet "$commit"
docker build --quiet --label "inferazo.catalog=$id" --label "inferazo.commit=$commit" -t "$image" "$src"
echo "built $image from $repo@$commit"
