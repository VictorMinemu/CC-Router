#!/usr/bin/env bash
# Throwaway spike: capture genuine Claude Code and Codex CLI traffic through mitmproxy.
set -euo pipefail
cd "$(dirname "$0")/../.."
CA="$HOME/.mitmproxy/mitmproxy-ca-cert.pem"
PROXY="http://127.0.0.1:8899"
rm -rf spike-out/fingerprints && mkdir -p spike-out/fingerprints

run_mitm() {
  SPIKE_CLI="$1" mitmdump -q -p 8899 -s scripts/spike/capture-addon.py >spike-out/mitm-"$1".log 2>&1 &
  MITM_PID=$!
  sleep 2
}
stop_mitm() { kill "$MITM_PID" 2>/dev/null || true; wait "$MITM_PID" 2>/dev/null || true; }

run_mitm claude-code
# Clean environment: a parent agent harness leaks CLAUDE_CODE_* / T3CODE_* variables
# that change the entrypoint, user-agent and system prompt of the child CLI.
clean_env() {
  env -i HOME="$HOME" USER="$USER" PATH="$PATH" TERM="${TERM:-xterm-256color}" LANG="${LANG:-en_US.UTF-8}" \
    HTTPS_PROXY="$PROXY" NODE_EXTRA_CA_CERTS="$CA" SSL_CERT_FILE="$CA" CODEX_CA_CERTIFICATE="$CA" "$@"
}
clean_env claude -p "Responde solo: hola" </dev/null || echo "claude exited with $?"
stop_mitm

run_mitm codex
for prompt in "Responde solo: hola" "Genera una imagen de un cuadrado rojo"; do
  clean_env codex exec --skip-git-repo-check -c model_provider=openai "$prompt" </dev/null || echo "codex exited with $?"
done
stop_mitm
