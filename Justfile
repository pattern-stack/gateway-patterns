default:
    @just --list

mod sdlc '.claude/sdlc.justfile'

# Where the stack runs. Override for another host: `GATEWAY_CT=505 just deploy`.
CT := env('GATEWAY_CT', '504')
HOST := env('GATEWAY_HOST', '10.88.111.51')
PORT := env('GATEWAY_PORT', '8090')
REMOTE := '/opt/ai-gateway'
STAMP := '/opt/ai-gateway/.deployed-commit'
TREE  := '/opt/ai-gateway/.deployed-tree'

# ---------------------------------------------------------------- development

# Typecheck and test everything.
verify:
    npm run typecheck
    npm run test

# Build all workspace packages.
build:
    npm run build

# ------------------------------------------------------------------ deploying

# Build, ship and restart the gateway service from the current commit.
deploy: _deploy-guard verify
    #!/usr/bin/env bash
    set -euo pipefail
    head=$(git rev-parse HEAD)
    echo "→ packaging ${head:0:8}"
    # git archive ships exactly what is committed — never working-tree cruft.
    # The box drifted from main three times before this recipe existed.
    git archive HEAD -o /tmp/gateway-deploy.tar.gz \
        package.json package-lock.json docker-compose.yml packages
    sudo pct exec {{CT}} -- mkdir -p /opt/stage
    sudo pct push {{CT}} /tmp/gateway-deploy.tar.gz /opt/stage/gateway-deploy.tar.gz
    sudo pct exec {{CT}} -- bash -c \
        'cd {{REMOTE}} && rm -rf packages package.json package-lock.json && tar xzf /opt/stage/gateway-deploy.tar.gz'
    echo "→ rebuilding"
    sudo pct exec {{CT}} -- bash -c 'cd {{REMOTE}} && docker compose up -d --build wrapper 2>&1 | tail -2'
    # Stamped only after the rebuild succeeds, so a failed deploy never claims
    # to be current. Two stamps: the commit for reporting, and a hash of what was
    # actually shipped for the drift decision — otherwise a docs-only commit
    # reports drift, and a check that cries wolf is one people learn to ignore.
    sudo pct exec {{CT}} -- bash -c "echo ${head} > {{STAMP}}"
    sudo pct exec {{CT}} -- bash -c "echo $(just _shipped-hash) > {{TREE}}"
    sleep 20
    just deploy-verify

# Is the running stack the commit we think it is?
deploy-status:
    #!/usr/bin/env bash
    set -euo pipefail
    head=$(git rev-parse HEAD)
    deployed=$(sudo pct exec {{CT}} -- cat {{STAMP}} 2>/dev/null || echo unknown)
    deployed_tree=$(sudo pct exec {{CT}} -- cat {{TREE}} 2>/dev/null || echo unknown)
    local_tree=$(just _shipped-hash)
    echo "  local HEAD : ${head}"
    echo "  deployed   : ${deployed}"
    if [ "$deployed" = "unknown" ] || [ "$deployed_tree" = "unknown" ]; then
        echo "  ⚠ no deploy stamp — the box predates 'just deploy'. Run it to establish one."
        exit 1
    fi
    if [ "$deployed_tree" != "$local_tree" ]; then
        echo "  ⚠ DRIFT — shipped files differ from this commit."
        git log --oneline "${deployed}..${head}" 2>/dev/null | sed 's/^/      missing: /' || true
        exit 1
    fi
    if [ "$deployed" != "$head" ]; then
        # Commits landed, but none of them touched anything that ships.
        echo "  ✓ in sync (deployed commit is older; shipped files identical)"
        exit 0
    fi
    echo "  ✓ in sync"

# Health plus a behavioural probe — a green container proves very little.
deploy-verify:
    #!/usr/bin/env bash
    set -euo pipefail
    base="http://{{HOST}}:{{PORT}}"
    echo "→ verifying ${base}"

    overall=$(curl -sf "${base}/api/console/status" | jq -r .overall)
    echo "  services   : ${overall}"
    if [ "$overall" = "down" ]; then echo "  ✗ stack is down"; exit 1; fi

    # The bypass guard must hold: routes we cannot redact must refuse, not forward.
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "${base}/v1/embeddings" -d '{}')
    echo "  bypass     : /v1/embeddings → ${code}"
    if [ "$code" != "501" ]; then
        echo "  ✗ expected 501 — a redaction gateway must not forward what it cannot redact"
        exit 1
    fi

    # Redaction itself, covering variant folding and propagation in one string.
    out=$(curl -sf -X POST "${base}/api/redact" -H 'Content-Type: application/json' \
        -d '{"text":"Nadia MacLeod, N. McLeod, and Thanks Nadia."}' | jq -r .text)
    echo "  redaction  : ${out}"
    case "$out" in
        *MacLeod*|*McLeod*|*Nadia*) echo "  ✗ a real name survived redaction"; exit 1 ;;
    esac
    echo "  ✓ verified"

# Refuse to ship anything that cannot be reproduced from git.
_deploy-guard:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$(git status --porcelain)" ]; then
        echo "✗ working tree is dirty — commit or stash first."
        echo "  Deploying uncommitted work is how the box stops matching main."
        git status --short | sed 's/^/    /'
        exit 1
    fi
    branch=$(git rev-parse --abbrev-ref HEAD)
    if ! git merge-base --is-ancestor HEAD "origin/${branch}" 2>/dev/null; then
        echo "✗ HEAD is not pushed — nobody else could reproduce this deploy."
        if [ "${GATEWAY_ALLOW_UNPUSHED:-}" != "1" ]; then
            echo "  Push first, or set GATEWAY_ALLOW_UNPUSHED=1 to override."
            exit 1
        fi
        echo "  (overridden by GATEWAY_ALLOW_UNPUSHED)"
    fi

# Hash of exactly the paths `deploy` ships — the real drift signal.
_shipped-hash:
    @git ls-tree HEAD package.json package-lock.json docker-compose.yml packages | git hash-object --stdin
