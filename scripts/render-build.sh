#!/bin/sh
set -eu

npm ci --include=dev
npm run build
