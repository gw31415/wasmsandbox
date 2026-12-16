#!/bin/sh
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
    printf 'Usage: %s <wasmsandbox checkout with npm ci already run>\n' "$0" >&2
    exit 2
fi

node_version=$(node -p 'process.versions.node')
case "$node_version" in
    24.*) ;;
    *) printf 'Node 24 is required (found %s).\n' "$node_version" >&2; exit 2 ;;
esac

wasmsandbox_dir=$(CDPATH='' cd -P -- "$1" && pwd -P)
if [ ! -f "$wasmsandbox_dir/package.json" ] ||
   [ "$(node -p 'require(process.argv[1]).name' "$wasmsandbox_dir/package.json")" != wasmsandbox ]; then
    printf 'Expected a wasmsandbox checkout: %s\n' "$1" >&2
    exit 2
fi

downstream_dir=$(mktemp -d "${TMPDIR:-/tmp}/wasmsandbox-downstream.XXXXXXXX")
trap 'rm -rf -- "$downstream_dir"' 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

git clone --depth=1 --branch main --no-tags -- \
    https://github.com/gw31415/discord-secretary-bot.git "$downstream_dir"

(
    cd "$downstream_dir"
    printf 'Checking discord-secretary-bot %s with Node %s\n' "$(git rev-parse HEAD)" "$node_version"
    npm ci
    npm install --no-save --install-links=false "$wasmsandbox_dir"

    # A passing run against the pinned copy would not test this checkout.
    actual=$(node -p 'require("node:fs").realpathSync("node_modules/wasmsandbox")')
    if [ "$actual" != "$wasmsandbox_dir" ]; then
        printf 'npm did not link the requested wasmsandbox checkout.\n' >&2
        exit 1
    fi
    git diff --exit-code -- package.json package-lock.json
    npm run check
    npm test
)
