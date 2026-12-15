#!/bin/sh
set -eu
cd /work/src
case "$OPTIMIZE" in speed) opt=-O2 ;; *) opt=-Oz ;; esac
exec clang --target=wasm32-wasip1 "$opt" -std=c17 -Wall -fdiagnostics-color=never main.c -Wl,--strip-all -o /work/out/module.wasm
