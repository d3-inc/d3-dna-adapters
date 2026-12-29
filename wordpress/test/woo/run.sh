#!/usr/bin/env bash
# Runs the plugin's WooCommerce half in a real shop (Docker): both of
# WooCommerce's order storages, each on PHP 8.3 and 7.4. Needs docker with compose.
# Usage: wordpress/test/woo/run.sh [tables|posts]   (one storage, else both; WOO_ZIP=<file> skips the download)
set -u
case "${1-}" in
  '') storages='yes no' ;;
  tables) storages=yes ;;
  posts) storages=no ;;
  *) echo "usage: $0 [tables|posts]" >&2; exit 2 ;;
esac
case "${WOO_ZIP:-/}" in /*) ;; *) WOO_ZIP="$PWD/$WOO_ZIP" ;; esac
cd "$(dirname "$0")"

WOO_VERSION=11.4.1
WOO_SHA256=6070f03b539574e8f74e1fecbe46f310f8319bdc5b75e67f2c080c1f0834b478
# WooCommerce 11.4 needs WordPress 7.1, which publishes no PHP 7.4 image: that one runs the 7.2 core this one installs.
export WORDPRESS_IMAGE=wordpress:7.2-php8.3-fpm@sha256:e721d0730263452683eb18f55805b1b5ebea1f7c63580c1f9e6975b7774baa62
export PHP74_IMAGE=wordpress:php7.4-apache@sha256:7e46cf3373751b6d62b7a0fc3a7d6686f641a34a2a0eb18947da5375c55fd009
export CLI_IMAGE=wordpress:cli-php8.3@sha256:e4980e3ef763ce7535049c05a54e906d95b16370f28ca02fa329a079eebf3f65
export DB_IMAGE=mariadb:11.4@sha256:5e73baf8179b29f115101bb102763a47a017361f3e9792daccba6646c3ab1532

compose() { docker compose -f compose.yml --profile tools "$@"; }
work=$(mktemp -d)
log="$work/setup.log"
fail() { echo "setup failed: $1" >&2; tail -40 "$log" >&2; exit 1; }
down() { compose down -v --remove-orphans >/dev/null 2>&1; }
trap 'down; rm -rf "$work"' EXIT

zip=${WOO_ZIP:-$work/woocommerce.zip}
if [ -z "${WOO_ZIP:-}" ]; then
  curl -fsSL -o "$zip" "https://downloads.wordpress.org/plugin/woocommerce.$WOO_VERSION.zip" || fail 'downloading WooCommerce'
fi
echo "$WOO_SHA256  $zip" | shasum -a 256 -c - >>"$log" 2>&1 || fail 'the WooCommerce zip is not the pinned one'

wp() { compose run --rm -T --no-deps php83 wp "$@" >>"$log" 2>&1; }

shop() {
  down
  compose up -d --quiet-pull db core >>"$log" 2>&1 || fail 'starting the shop'
  for _ in $(seq 1 240); do
    compose exec -T core test -f /var/www/html/wp-config.php >/dev/null 2>&1 && break
    sleep 0.5
  done
  compose exec -T core test -f /var/www/html/wp-config.php >>"$log" 2>&1 || fail 'WordPress never came up'
  compose cp "$zip" core:/tmp/woocommerce.zip >>"$log" 2>&1 || fail 'copying WooCommerce in'
  compose exec -T core sh -c 'cd /var/www/html && php -r "\$z = new ZipArchive; \$z->open(\"/tmp/woocommerce.zip\") === true && \$z->extractTo(\"wp-content/plugins\") || exit(1);" &&
    mkdir -p wp-content/upgrade wp-content/uploads && chown -R www-data:www-data wp-content/plugins/woocommerce wp-content/upgrade wp-content/uploads && chown www-data:www-data . wp-content' >>"$log" 2>&1 || fail 'unpacking WooCommerce'
  compose run --rm -T --no-deps --entrypoint cat php83 /usr/local/bin/wp > "$work/wp-cli.phar" 2>>"$log" || fail 'reading wp-cli'
  compose cp "$work/wp-cli.phar" core:/var/www/html/wp-cli.phar >>"$log" 2>&1 || fail 'copying wp-cli in'
  compose exec -T core chmod 644 /var/www/html/wp-cli.phar >>"$log" 2>&1 || fail 'wp-cli mode'

  wp core install --url=https://shop.example --title=Shop --admin_user=admin --admin_password=admin \
    --admin_email=owner@example.com --skip-email || fail 'wp core install'
  wp plugin activate woocommerce d3-dna || fail 'activating the plugins'
  wp rewrite structure '/%postname%/' || fail 'wp rewrite structure'
  wp eval-file /cases/shop.php "$1" || fail 'setting the shop up'
}

failed=0
for storage in $storages; do
  shop "$storage"
  for php in php83 php74; do
    wp=(); [ "$php" = php83 ] && wp=(wp)
    echo "--- $php, $([ "$storage" = yes ] && echo 'new order tables' || echo 'orders as posts')"
    compose run --rm -T --no-deps "$php" ${wp[@]+"${wp[@]}"} eval-file /cases/cases.php "$storage" "$php" || failed=1
    compose run --rm -T --no-deps -e DNA_PAY_LINK_PATH= "$php" ${wp[@]+"${wp[@]}"} eval-file /cases/off.php || failed=1
  done
done
exit "$failed"
