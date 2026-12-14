FROM wordpress:cli-php8.4 AS wpcli
FROM wordpress:php8.4-fpm
COPY --from=wpcli /usr/local/bin/wp /usr/local/bin/wp
