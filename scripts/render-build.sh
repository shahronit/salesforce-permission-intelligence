#!/bin/sh
set -eu

npm ci --include=dev
npm run build

mkdir -p .sf-cli
printf '%s\n' '{"name":"sf-cli","private":true}' > .sf-cli/package.json
npm install --prefix .sf-cli @salesforce/cli@2.152.14
