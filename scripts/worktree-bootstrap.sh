#!/usr/bin/env bash

set -euo pipefail

WORKTREE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$WORKTREE_ROOT/bot"

# Seed node_modules with hard links to the main checkout's copy when both use the same lockfile.
# A fresh `bun install` writes about 520 MB per worktree (two 210 MB Claude Code binaries among
# them), and the disk-pressure cleanup empties Bun's cache, so every task worktree wrote it all
# again. On 2026-12-11 03:16 UTC one implementation worktree's install drained through the
# agents' 30 MB/s write cap for ~17 s; the shared ext4 journal held the ledger's durability sync
# 9.1 s and blocked Concierge's owner and the command intake for up to 6.9 s. Hard links write only
# directory entries. When the install below changes a package, Bun writes new files rather than
# into the linked ones (checked 2026-12-11 by upgrading a hard-linked package: the original kept
# its bytes), so the main checkout's copy stays intact.
MAIN_BOT="$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)/bot"
if [ ! -e node_modules ] && [ "$MAIN_BOT" != "$PWD" ] && [ -d "$MAIN_BOT/node_modules" ] \
  && cmp -s "$MAIN_BOT/bun.lock" bun.lock; then
  cp -al "$MAIN_BOT/node_modules" node_modules
fi
bun install --frozen-lockfile
