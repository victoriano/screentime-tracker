#!/bin/zsh
# Publish the dashboard on Cloudflare (free plan): a Worker with the static site + the R2 bucket
# behind one password. The data itself is uploaded hourly by scripts/sync_r2.py (rebuild job).
#
# Needs in local.env (see local.env.example):
#   CF_API_TOKEN_OP_REF, CF_ACCOUNT_ID_OP_REF   Cloudflare token (Workers, R2, DNS) and account id
#   R2_BUCKET                                   bucket name (default screentime)
#   STT_CLOUD_DOMAIN                            optional custom domain, e.g. screentime.example.com
#   STT_CLOUD_EMAILS                            who may log in (comma-separated); each must be a verified
#                                               Email Routing destination address in your account
#   STT_CLOUD_MAIL_FROM                         sender for login links, on a domain with Email Routing on
#   STT_CLOUD_SESSION_KEY_OP_REF                cookie signing key (change it to log out every device)
#   STT_CLOUD_API_TOKEN_OP_REF                  optional read-only API token for /data/daily/daily.json
#                                               (only its SHA-256 goes to the Worker, as API_TOKEN_SHA256)
set -euo pipefail
ROOT=${0:A:h:h}
cd "$ROOT"
set -a; source ./local.env; set +a

export CLOUDFLARE_API_TOKEN=$(op read "$CF_API_TOKEN_OP_REF")
export CLOUDFLARE_ACCOUNT_ID=$(op read "$CF_ACCOUNT_ID_OP_REF")
NAME=${STT_CLOUD_WORKER:-screentime}
export WRANGLER_HIDE_BANNER=true

cd dashboard
rm -rf out
STT_CLOUD=1 pnpm exec next build

EMAILS_JSON=""
for e in ${(s:,:)${STT_CLOUD_EMAILS// /}}; do EMAILS_JSON+="${EMAILS_JSON:+, }\"$e\""; done
if [[ -n ${STT_CLOUD_DOMAIN:-} ]]; then
  ROUTES=", \"workers_dev\": false, \"routes\": [{ \"pattern\": \"$STT_CLOUD_DOMAIN\", \"custom_domain\": true }]"
else
  ROUTES=", \"workers_dev\": true"
fi
print -r -- "{
  \"name\": \"$NAME\",
  \"main\": \"worker.js\",
  \"compatibility_date\": \"2026-12-01\",
  \"assets\": { \"directory\": \"../out\", \"binding\": \"ASSETS\", \"run_worker_first\": true, \"html_handling\": \"auto-trailing-slash\", \"not_found_handling\": \"404-page\" },
  \"r2_buckets\": [{ \"binding\": \"BUCKET\", \"bucket_name\": \"${R2_BUCKET:-screentime}\" }],
  \"send_email\": [{ \"name\": \"MAIL\", \"allowed_destination_addresses\": [${EMAILS_JSON}] }],
  \"vars\": { \"ALLOWED_EMAILS\": \"$STT_CLOUD_EMAILS\", \"MAIL_FROM\": \"$STT_CLOUD_MAIL_FROM\" }${ROUTES}
}" > cloud/wrangler.generated.jsonc

WR=(pnpm dlx wrangler@4)
$WR deploy -c cloud/wrangler.generated.jsonc
op read "$STT_CLOUD_SESSION_KEY_OP_REF" | $WR secret put SESSION_KEY -c cloud/wrangler.generated.jsonc
if [[ -n ${STT_CLOUD_API_TOKEN_OP_REF:-} ]]; then
  op read "$STT_CLOUD_API_TOKEN_OP_REF" | tr -d '\n' | shasum -a 256 | cut -d' ' -f1 | $WR secret put API_TOKEN_SHA256 -c cloud/wrangler.generated.jsonc
fi
echo "Published: https://${STT_CLOUD_DOMAIN:-$NAME.<your-subdomain>.workers.dev}"

# The static cloud build rewrites Turbopack's server chunks in .next; rebuild the local server so it keeps working.
if launchctl print "gui/$(id -u)/me.victoriano.screentime-dashboard" >/dev/null 2>&1; then
  pnpm exec next build >/dev/null && launchctl kickstart -k "gui/$(id -u)/me.victoriano.screentime-dashboard" && echo "Local dashboard rebuilt"
fi
