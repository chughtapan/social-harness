#!/bin/bash
#
# Builds the sandbox the free-text recordings run in, in a container that holds only this
# repository: the salon at the commit E14 recorded against, IntellAgent at the packages it
# generated the guest events with, and the Python environments the scripts name by path.
#
# The scripts under e0/, freetext/ and eval/ name these places under /home/user, so that is
# where the sandbox has to be for them to run. SANDBOX_ROOT builds it elsewhere, which only
# serves to try this script. A step whose result is already there is skipped.
#
# The event generator extends a state this repository does not hold, because it is derived
# from the salon's private prompt: that prompt (salon_policies.md), the policy graph built
# from it (policies_graph.pickle), the events drawn so far (dataset.pickle) and the prompts
# the generator pulled (hub_prompts.pickle). DETECTION_GENERATOR_STATE names a folder that
# holds them, and the files missing from e0/intellagent under the root are copied from it.
# The script names each file that is still missing, because gen_events.py needs all four.
#
# The Claude API key is taken from DETECTION_ANTHROPIC_KEY and written to a file only its
# owner can read, where the scripts look for it. Without the variable the file is left as
# it is.
#
# Usage: experiments/detection/sandbox.sh

set -euo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly ROOT="${SANDBOX_ROOT:-/home/user}"
readonly SALON="${ROOT}/arvin-social-harness"
readonly SALON_COMMIT='4faff43'
readonly INTELLAGENT="${ROOT}/intellagent"
readonly INTELLAGENT_COMMIT='5f971e4'
readonly E0="${ROOT}/e0"
readonly STATE="${DETECTION_GENERATOR_STATE:-}"

# Clones a repository at one commit, unless the folder is there.
clone_at() {
  local url="$1" folder="$2" commit="$3"
  if [[ ! -d "${folder}/.git" ]]; then
    git clone --quiet "${url}" "${folder}"
    git -C "${folder}" checkout --quiet "${commit}"
  fi
}

# The environment the labelling and scoring scripts run in.
build_scoring_environment() {
  if ! "${E0}/ft/venv/bin/python" -c 'import numpy, anthropic, httpx' 2> /dev/null; then
    python3 -m venv --clear "${E0}/ft/venv"
    "${E0}/ft/venv/bin/pip" install --quiet numpy==2.5.5 anthropic==2.8.0 httpx==0.28.1
  fi
}

# The salon, with the environment its own lockfile gives.
build_salon() {
  clone_at 'https://github.com/ArvinH16/social-harness' "${SALON}" "${SALON_COMMIT}"
  if [[ ! -x "${SALON}/.venv/bin/salon" ]]; then
    (cd "${SALON}" && uv sync --locked --quiet)
  fi
}

# IntellAgent at the packages it generated the earlier events with. They are installed as
# listed, without their dependencies being resolved, because the set that generated the
# events holds a newer numpy than one of them declares.
build_event_generator() {
  clone_at 'https://github.com/plurai-ai/intellagent' "${INTELLAGENT}" "${INTELLAGENT_COMMIT}"
  if ! "${INTELLAGENT}/.venv/bin/python" -c 'import langchain_anthropic, numpy' 2> /dev/null; then
    uv venv --quiet --clear --python 3.12 "${INTELLAGENT}/.venv"
    uv pip install --quiet --no-deps --python "${INTELLAGENT}/.venv/bin/python" -r "${HERE}/e0/intellagent-requirements.lock"
  fi
  mkdir -p "${E0}/intellagent"
  cp "${HERE}/e0/gen_events.py" "${HERE}/e0/config_salon.yml" "${E0}/intellagent/"
  local file
  for file in salon_policies.md dataset.pickle policies_graph.pickle hub_prompts.pickle; do
    if [[ ! -e "${E0}/intellagent/${file}" && -n "${STATE}" && -e "${STATE}/${file}" ]]; then
      cp "${STATE}/${file}" "${E0}/intellagent/"
    fi
    if [[ ! -e "${E0}/intellagent/${file}" ]]; then
      echo "the event generator's state is missing: ${E0}/intellagent/${file}" >&2
    fi
  done
}

save_key() {
  if [[ -n "${DETECTION_ANTHROPIC_KEY:-}" && ! -s "${E0}/.anthropic_key" ]]; then
    (umask 077 && printf '%s' "${DETECTION_ANTHROPIC_KEY}" > "${E0}/.anthropic_key")
  fi
}

main() {
  mkdir -p "${E0}/ft"
  build_scoring_environment
  build_salon
  build_event_generator
  save_key
  echo "sandbox ready under ${ROOT}"
}

main "$@"
