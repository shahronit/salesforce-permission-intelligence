#!/bin/sh
set -eu

DATA_ROOT="${SPI_DATA_DIR:-/var/data}"
mkdir -p "$DATA_ROOT" "$DATA_ROOT/sf-home/.sf" "$DATA_ROOT/sf-home/.sfdx"

if [ -n "${HOME:-}" ]; then
  rm -rf "$HOME/.sf" "$HOME/.sfdx"
  ln -s "$DATA_ROOT/sf-home/.sf" "$HOME/.sf"
  ln -s "$DATA_ROOT/sf-home/.sfdx" "$HOME/.sfdx"
fi

export PATH="$PWD/node_modules/.bin:$PWD/.sf-cli/node_modules/.bin:$PATH"
export SFDX_USE_GENERIC_UNIX_KEYCHAIN=true
export SF_USE_GENERIC_UNIX_KEYCHAIN=true
export SPI_HOST="${SPI_HOST:-0.0.0.0}"
export SPI_PORT="${PORT:-4317}"
export SPI_HEADLESS=true
export NODE_ENV=production

exec npm start
