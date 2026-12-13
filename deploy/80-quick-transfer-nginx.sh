#!/bin/sh
set -eu

# 此脚本位于 Certbot 公共 hook 目录，但只响应本站证书。
if [ "${RENEWED_LINEAGE:-}" != /etc/letsencrypt/live/transfer.yxswy.com ]; then
    exit 0
fi
/usr/sbin/nginx -t
/usr/bin/systemctl reload nginx
