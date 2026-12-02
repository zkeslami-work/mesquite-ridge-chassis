#!/usr/bin/env bash
# Spike S3: deploys the whoami Glia Function and one GIG custom configuration that points at it.
#
# The steps follow the Functions runbook that worked for the Temenos function in another account:
# operator token, create the function, upload a version, poll its build task, deploy it through
# /deployments, then create the GIG configuration with base_roles set.
#
# Untested here: whether GIG accepts an empty external_configuration_ids list.
# If it refuses, the script stops and prints the response. Discuss before working around it.
#
# Required environment:
#   GLIA_OPERATOR_KEY_ID      operator API key id, from Glia Hub
#   GLIA_OPERATOR_KEY_SECRET  operator API key secret
#   GLIA_SITE_ID              the site the function belongs to
# Optional:
#   GLIA_API_BASE             defaults to https://api.glia.com
#   FUNCTION_ID               reuse an existing function, skip creating one
#   DRY_RUN=1                 print what would be sent, send nothing
#
# Output: ids go to data/spike/whoami.env. Secrets are never printed.

set -euo pipefail

API="${GLIA_API_BASE:-https://api.glia.com}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${HERE}/../.." && pwd)"
OUT="${ROOT}/data/spike"
GIG="${API}/api/v2/integrations-gateway"

# Read .env when it exists, so the keys never go on the command line.
if [[ -f "${ROOT}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${ROOT}/.env"
  set +a
  API="${GLIA_API_BASE:-https://api.glia.com}"
  GIG="${API}/api/v2/integrations-gateway"
fi

for var in GLIA_OPERATOR_KEY_ID GLIA_OPERATOR_KEY_SECRET GLIA_SITE_ID; do
  if [[ -z "${!var:-}" ]]; then
    echo "missing required env var: ${var}" >&2
    exit 64
  fi
done
command -v jq >/dev/null || { echo "jq is required" >&2; exit 69; }
mkdir -p "${OUT}"

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "DRY_RUN: would create function mesquite-spike-whoami on site ${GLIA_SITE_ID} at ${API}" >&2
  jq -n --rawfile code "${ROOT}/glia/function/whoami.js" '{code_chars: ($code | length)}' >&2
  jq --arg function_id "${FUNCTION_ID:-dry-run-function-id}" '.destination_config.function_id = $function_id' \
    "${ROOT}/glia/gig/spike-whoami.json" >&2
  exit 0
fi

# Sends a request and prints the body. Stops with the response on an unexpected status.
request() {
  local method="$1" url="$2" expected="$3" data="${4:-}" body status
  body="$(mktemp)"
  local args=(-sS -o "${body}" -w '%{http_code}' -X "${method}" "${url}"
    -H "Authorization: Bearer ${TOKEN}" -H 'Content-Type: application/json')
  if [[ -n "${data}" ]]; then args+=(--data-binary "${data}"); fi
  status="$(curl "${args[@]}")"
  if [[ ! " ${expected} " =~ " ${status} " ]]; then
    echo "${method} ${url} returned HTTP ${status}, expected ${expected}:" >&2
    jq . <"${body}" >&2 2>/dev/null || cat "${body}" >&2
    rm -f "${body}"
    exit 1
  fi
  cat "${body}"
  rm -f "${body}"
}

echo "==> operator token" >&2
TOKEN="$(curl -sS -X POST "${API}/operator_authentication/tokens" \
  -H 'Accept: application/vnd.salemove.v1+json' -H 'Content-Type: application/json' \
  --data-binary "$(jq -n --arg id "${GLIA_OPERATOR_KEY_ID}" --arg secret "${GLIA_OPERATOR_KEY_SECRET}" \
    '{api_key_id: $id, api_key_secret: $secret}')" | jq -r '.token // empty')"
if [[ -z "${TOKEN}" ]]; then
  echo "no token returned. Check the key id, secret and GLIA_API_BASE." >&2
  exit 1
fi

if [[ -z "${FUNCTION_ID:-}" ]]; then
  echo "==> creating function" >&2
  FUNCTION_ID="$(request POST "${API}/functions" "200 201" "$(jq -n --arg site "${GLIA_SITE_ID}" \
    '{site_id: $site, name: "mesquite-spike-whoami", description: "Spike S3 for the Mesquite Ridge prototype. Reports what a tool call sees. Delete after M0."}')" \
    | jq -re '.id')"
fi
echo "    FUNCTION_ID=${FUNCTION_ID}" >&2

echo "==> uploading a version" >&2
TASK="$(request POST "${API}/functions/${FUNCTION_ID}/versions" "200 201 202" \
  "$(jq -n --rawfile code "${ROOT}/glia/function/whoami.js" '{code: $code}')" | jq -re '.self')"
[[ "${TASK}" == http* ]] || TASK="${API}${TASK}"

echo "==> waiting for the build (1 to 3 minutes)" >&2
VERSION_ID=""
for _ in $(seq 1 40); do
  sleep 8
  TASK_BODY="$(request GET "${TASK}" "200")"
  STATUS="$(jq -r '.status' <<<"${TASK_BODY}")"
  echo "    build ${STATUS}" >&2
  if [[ "${STATUS}" == "completed" ]]; then
    VERSION_ID="$(jq -re '.entity.id' <<<"${TASK_BODY}")"
    break
  fi
  if [[ "${STATUS}" == "failed" ]]; then
    echo "build failed:" >&2
    jq . <<<"${TASK_BODY}" >&2
    exit 1
  fi
done
[[ -n "${VERSION_ID}" ]] || { echo "build did not finish in time" >&2; exit 1; }
echo "    VERSION_ID=${VERSION_ID}" >&2

echo "==> deploying the version" >&2
request POST "${API}/functions/${FUNCTION_ID}/deployments" "200 201 202" \
  "$(jq -n --arg v "${VERSION_ID}" '{version_id: $v}')" >/dev/null

echo "==> creating the GIG configuration" >&2
CONFIG_ID="$(request POST "${GIG}/configurations/" "201" \
  "$(jq --arg f "${FUNCTION_ID}" '.destination_config.function_id = $f' "${ROOT}/glia/gig/spike-whoami.json")" \
  | jq -re '.id')"
echo "    CONFIG_ID=${CONFIG_ID}" >&2

cat >"${OUT}/whoami.env" <<EOF
FUNCTION_ID=${FUNCTION_ID}
VERSION_ID=${VERSION_ID}
CONFIG_ID=${CONFIG_ID}
EOF

echo "==> calling the endpoint directly (no engagement, so engagement_id should be empty)" >&2
request POST "${GIG}/ext/mesquite/spike/whoami" "200" '{"note":"deploy check"}' \
  | jq '(.raw_response.body | fromjson?) // .'

echo "==> done. Ids saved to data/spike/whoami.env" >&2
echo "    Function logs: GET ${API}/functions/${FUNCTION_ID}/logs" >&2
