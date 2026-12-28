#!/usr/bin/env bash
# Checks the plugin's PHP, and its tests', against style/phpcs.xml, with PHP in Docker.
# Usage: wordpress/style/run.sh   (PHPCS_PHAR=<file> skips the download)
set -euo pipefail
case "${PHPCS_PHAR:-/}" in /*) ;; *) PHPCS_PHAR="$PWD/$PHPCS_PHAR" ;; esac
cd "$(dirname "$0")/.."

PHPCS_VERSION=4.0.4
PHPCS_SHA256=4b010cd21d8bc8a17e2504792e3c77ef8259126f24caf7eafe7eddef1fa871e9
PHP_IMAGE=php:8.3-cli@sha256:628102249d93494233b54490b785f12db9cd60f4dc89416dfca15973f2125f10

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
phar=${PHPCS_PHAR:-$work/phpcs.phar}
if [ -z "${PHPCS_PHAR:-}" ]; then
  curl -fsSL -o "$phar" "https://github.com/PHPCSStandards/PHP_CodeSniffer/releases/download/$PHPCS_VERSION/phpcs.phar"
fi
echo "$PHPCS_SHA256  $phar" | shasum -a 256 -c - >/dev/null || { echo 'phpcs.phar is not the pinned one' >&2; exit 1; }

docker run --rm --network none -v "$PWD":/wordpress:ro -v "$phar":/phpcs.phar:ro -w /wordpress "$PHP_IMAGE" \
  php /phpcs.phar --standard=style/phpcs.xml --report=full --report-width=160 "$@"
echo 'PHP style: passed'
