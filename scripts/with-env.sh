#!/usr/bin/env bash
# Central environment entrypoint for Terraform and the five Linear Workers.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export REPO_ROOT

# The operator supplies a trusted shell-compatible reference template.
# Resolve exported op:// references before dispatch; never source resolved values.
resolved=false
if [[ "${1:-}" == --resolved-env ]]; then
  resolved=true
  shift
fi
if [[ "$resolved" == false ]]; then
  ENV_FILE="${LINEAR_AGENTS_ENV_FILE:-${REPO_ROOT}/.env}"
  if [[ ! -f "${ENV_FILE}" ]]; then
    echo "Missing ${ENV_FILE}. Select a trusted reference template with LINEAR_AGENTS_ENV_FILE." >&2
    exit 1
  fi
  set -a

  # Source only the operator-selected trusted template (a shell file).
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
  set +a
fi

has_references() {
  local name
  while IFS= read -r name; do
    if [[ "${!name:-}" == op://* ]]; then return 0; fi
  done < <(compgen -e)
  return 1
}
if has_references; then
  if [[ "$resolved" == true ]]; then
    echo "Unresolved 1Password references; refusing to dispatch." >&2
    exit 1
  fi
  if ! command -v op >/dev/null 2>&1; then
    echo "1Password CLI is required for secret references." >&2
    exit 127
  fi
  exec op run -- bash "${BASH_SOURCE[0]}" --resolved-env "$@"
fi
# Do not expose the Connect bootstrap credential to Worker or Terraform commands.
unset OP_CONNECT_TOKEN OP_SERVICE_ACCOUNT_TOKEN

usage() {
  echo "Usage: scripts/with-env.sh terraform <terraform args...>" >&2
  echo "       scripts/with-env.sh worker <antigravity|trae|chatgpt|chatgpt-cli|gemini|gemma|mock> <dev|deploy|sync-secrets|types>" >&2
  echo "       scripts/with-env.sh bridge <node args...>" >&2
  echo "       scripts/with-env.sh linear-projects" >&2
  exit 2
}
require() {
  local key="$1"
  if [[ -z "${!key:-}" ]]; then echo "Missing environment variable: ${key}" >&2; exit 1; fi
}
export TF_VAR_cloudflare_account_id="${CLOUDFLARE_ACCOUNT_ID:-}"
export TF_VAR_cloudflare_zone_id="${CLOUDFLARE_ZONE_ID:-}"
export TF_VAR_cloudflare_domain="${DOMAIN:-}"

case "${1:-}" in
  mock-end)
    shift
    require BRIDGE_SHARED_SECRET
    cd "${REPO_ROOT}"
    exec node "${REPO_ROOT}/scripts/mock-agent-end.mjs" "$@"
    ;;
  mock-submit)
    shift
    require BRIDGE_SHARED_SECRET
    cd "${REPO_ROOT}"
    exec node "${REPO_ROOT}/scripts/mock-agent-submit.mjs" "$@"
    ;;
  mock-agent)
    shift
    require LINEAR_API_KEY
    cd "${REPO_ROOT}"
    exec node "${REPO_ROOT}/scripts/mock-agent.mjs" "$@"
    ;;
  linear-projects)
    require LINEAR_API_KEY
    cd "${REPO_ROOT}"
    exec node "${REPO_ROOT}/scripts/linear-projects.mjs"
    ;;
  terraform)
    shift
    cd "${REPO_ROOT}/infrastructure/cloudflare"
    if ! command -v terraform >/dev/null 2>&1; then
      echo "Terraform CLI is not installed or is not on PATH." >&2
      echo "On macOS, install it with: brew tap hashicorp/tap && brew install hashicorp/tap/terraform" >&2
      echo "Then verify with: terraform version" >&2
      exit 127
    fi
    exec terraform "$@"
    ;;
  bridge)
    shift
    require BRIDGE_SHARED_SECRET
    cd "${REPO_ROOT}"
    exec node "${REPO_ROOT}/linear-agent-bridge/agent-bridge.mjs" "$@"
    ;;
  worker)
    shift
    agent="${1:-}"; action="${2:-}"; shift 2 || usage
    # Resolve current location and credential identity from Agent Registry v2.
    worker_info="$(node "${REPO_ROOT}/scripts/registry-worker-info.mjs" "${agent}")" || exit 2
    IFS=$'\t' read -r worker_dir prefix credential_prefix <<< "${worker_info}"
    [[ -n "${worker_dir}" && -n "${prefix}" && -n "${credential_prefix}" ]] || usage
    if [[ "${action}" == kv ]]; then
      require CLOUDFLARE_ACCOUNT_ID
      require CLOUDFLARE_API_TOKEN
      cd "${REPO_ROOT}"
      node "${REPO_ROOT}/scripts/setup-kv.mjs" "${agent}"
      exit $?
    fi
    cd "${worker_dir}"
    wrangler_bin="${REPO_ROOT}/node_modules/.bin/wrangler"
    if [[ ! -x "${wrangler_bin}" ]]; then
      echo "Wrangler is not installed. Run npm ci from ${REPO_ROOT} first." >&2
      exit 1
    fi
    # Keep domain, OAuth endpoints and KV IDs in the untracked .env.
    # Generate a short-lived Wrangler config beside its source entrypoint.
    temp_config="${worker_dir}/wrangler.local.$.$RANDOM.jsonc"
    cleanup_config() { rm -f -- "${temp_config}"; }
    trap cleanup_config EXIT
    node "${REPO_ROOT}/scripts/render-wrangler.mjs" "${agent}" "${temp_config}"
    sync_worker_secrets() {
      require BRIDGE_SHARED_SECRET
      local key sourced_key
      for key in LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET LINEAR_WEBHOOK_SECRET; do
        sourced_key="${credential_prefix}_${key}"
        require "${sourced_key}"
      done
      for key in LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET LINEAR_WEBHOOK_SECRET; do
        sourced_key="${credential_prefix}_${key}"
        printf '%s' "${!sourced_key}" | "${wrangler_bin}" secret put "${key}" --config "${temp_config}"
      done
      printf '%s' "${BRIDGE_SHARED_SECRET}" | "${wrangler_bin}" secret put BRIDGE_SHARED_SECRET --config "${temp_config}"
      # Map the existing agent GitHub secret from .env to the webhook HMAC binding.
      # Confirm the GitHub App webhook setting uses this same value.
      sourced_key="${prefix}_GITHUB_SECRET"
      if [[ -n "${!sourced_key:-}" ]]; then
        printf '%s' "${!sourced_key}" | "${wrangler_bin}" secret put GITHUB_WEBHOOK_SECRET --config "${temp_config}"
        echo "Synced GitHub webhook secret for ${agent}."
      else
        echo "No GitHub webhook secret configured for ${agent}; existing Cloudflare secrets are unchanged."
      fi
      if [[ "${agent}" == chatgpt && -n "${CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN:-}" ]]; then
        if [[ "${#CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN}" -lt 32 ]]; then
          echo "CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN must have at least 32 characters" >&2
          exit 1
        fi
        printf '%s' "${CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN}" |
          "${wrangler_bin}" secret put EVENT_INTELLIGENCE_INTAKE_TOKEN --config "${temp_config}"
        echo "Synced isolated ChatGPT reviewer intake credential."
      fi
      echo "Synced Linear and bridge secrets for ${agent}."
    }
    case "${action}" in
      types) "${wrangler_bin}" types --config "${temp_config}" "$@" ;;
      sync-secrets) sync_worker_secrets ;;
      deploy)
        # Fail before deployment if secret values are missing, to avoid a partial setup.
        if [[ "${agent}" == chatgpt && "${CHATGPT_EVENT_INTELLIGENCE_MODE:-off}" == shadow ]]; then
          intake_token="${CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN:-}"
          if [[ "${#intake_token}" -lt 32 ]]; then
            echo "Reviewer shadow deployment requires a dedicated 32+ character intake token" >&2
            exit 1
          fi
        fi
        require BRIDGE_SHARED_SECRET
        require "${credential_prefix}_LINEAR_CLIENT_ID"
        require "${credential_prefix}_LINEAR_CLIENT_SECRET"
        require "${credential_prefix}_LINEAR_WEBHOOK_SECRET"
        if [[ "${agent}" == chatgpt && "${CHATGPT_EVENT_INTELLIGENCE_MODE:-off}" == shadow ]]; then
          # Provision isolated reviewer credentials before enabling a new shadow
          # route; missing credentials must fail closed throughout rollout.
          sync_worker_secrets
          "${wrangler_bin}" deploy --config "${temp_config}" "$@"
        else
          "${wrangler_bin}" deploy --config "${temp_config}" "$@"
          sync_worker_secrets
        fi
        ;;
      dev)
        if [[ -e .dev.vars ]]; then
          echo "Refusing to overwrite pre-existing ${worker_dir}/.dev.vars" >&2
          exit 1
        fi
        require BRIDGE_SHARED_SECRET
        umask 077
        : > .dev.vars
        cleanup() { rm -f -- .dev.vars; cleanup_config; }
        trap cleanup EXIT INT TERM
        for key in LINEAR_CLIENT_ID LINEAR_CLIENT_SECRET LINEAR_WEBHOOK_SECRET; do
          sourced_key="${credential_prefix}_${key}"
          require "${sourced_key}"
          KEY="${key}" VALUE="${!sourced_key}" python3 -c 'import json,os; print(os.environ["KEY"]+"="+json.dumps(os.environ["VALUE"]))' >> .dev.vars
        done
        KEY=BRIDGE_SHARED_SECRET VALUE="${BRIDGE_SHARED_SECRET}" python3 -c 'import json,os; print(os.environ["KEY"]+"="+json.dumps(os.environ["VALUE"]))' >> .dev.vars
        sourced_key="${prefix}_GITHUB_SECRET"
        if [[ -n "${!sourced_key:-}" ]]; then
          KEY=GITHUB_WEBHOOK_SECRET VALUE="${!sourced_key}" python3 -c 'import json,os; print(os.environ["KEY"]+"="+json.dumps(os.environ["VALUE"]))' >> .dev.vars
        fi
        if [[ "${agent}" == chatgpt && -n "${CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN:-}" ]]; then
          KEY=EVENT_INTELLIGENCE_INTAKE_TOKEN VALUE="${CHATGPT_EVENT_INTELLIGENCE_INTAKE_TOKEN}" python3 -c 'import json,os; print(os.environ["KEY"]+"="+json.dumps(os.environ["VALUE"]))' >> .dev.vars
        fi
        "${wrangler_bin}" dev --config "${temp_config}" "$@"
        ;;
      *) usage ;;
    esac
    ;;
  *) usage ;;
esac
