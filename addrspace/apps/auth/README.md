# Cluster SSO

Pocket ID provides local-only OIDC at `https://id.thejeffer.net`. Tinyauth is
the shared Traefik forward-auth endpoint at `https://auth.thejeffer.net`.
Both use SQLite persisted under `/persist`; neither relies on a third-party
identity provider.

## Caller regimes

- Human browser sessions use Tinyauth forward-auth backed by Pocket ID. Keep
  this cookie/redirect flow on browser-oriented routes.
- API clients use the `auth-api` Traefik forward-auth middleware. It accepts
  Pocket ID JWT access tokens (JWKS signature, issuer, audience, expiry, and
  required scope checks) or per-client opaque bearer tokens whose SHA-256
  hashes are held in Kubernetes Secrets. API failures are JSON 401/403
  responses, never browser login redirects.
- Phase 1 attaches `auth-api` to Ollama's `/api` and `/v1` routes. The current
  laptop/OpenCode flow uses a scoped opaque PAT. Pocket ID M2M clients and
  federated Kubernetes service-account credentials are reserved for later
  service-to-service adoption.

The auth-gate implementation is mounted from `auth-gate.js` into the pinned
Node runtime image. It only authorizes the explicitly allowlisted Ollama API
paths and `ollama:invoke` scope; model pull, delete, create, and push endpoints
are intentionally not exposed through the external Ingress. Its token Secret
is optional at pod startup so Pocket ID JWT validation remains available before
the first PAT is provisioned.

### Ollama API token bootstrap

Generate a distinct high-entropy token per client and store only its SHA-256
hash in `auth/ollama-api-tokens`. Keep the plaintext in the client's protected
local configuration; never commit it or inject it into OpenCode's process
environment. Example bootstrap from a trusted
operator shell (requires `openssl`, `sha256sum`, `jq`, `kubectl`, and
`kubeseal`):

```sh
umask 077
OLLAMA_API_KEY="$(openssl rand -hex 32)"
TOKEN_HASH="$(printf '%s' "$OLLAMA_API_KEY" | sha256sum | cut -d ' ' -f1)"
EXPIRES="$(date -u -d '+90 days' '+%Y-%m-%dT%H:%M:%SZ')"
TOKEN_FILE="$(mktemp)"
trap 'rm -f "$TOKEN_FILE"' EXIT
jq -n --arg hash "$TOKEN_HASH" --arg expires "$EXPIRES" \
  '{tokens:[{id:"laptop-opencode",subject:"ogle",name:"laptop-opencode",sha256:$hash,scopes:["ollama:invoke"],expires:$expires}]}' \
  > "$TOKEN_FILE"
kubectl create secret generic ollama-api-tokens --namespace auth \
  --from-file=tokens.json="$TOKEN_FILE" --dry-run=client -o yaml \
  | kubeseal --format yaml \
      --controller-name sealed-secrets-controller \
      --controller-namespace kube-system \
  > addrspace/apps/auth/ollama-api-tokens.sealed.yaml
```

Add the resulting SealedSecret to `kustomization.yaml`, commit it, and deliver
the plaintext token to the laptop via its local secret manager. For OpenCode,
store it as the Ollama provider's `options.apiKey` in
`~/.config/opencode/opencode.json` and keep that file at mode `0600`. The
auth-gate accepts token
updates through the mounted Secret; Kubernetes volume updates are read on each
request. Revoke a token by removing its hash from the JSON, resealing, and
reconciling. Use separate token IDs/hashes per laptop or service for individual
revocation and audit attribution.

Pocket ID JWTs use an API resource audience of
`https://ollama.thejeffer.net` and must carry `ollama:invoke`. Registering those
API resources and clients in Pocket ID remains a manual/bootstrap operation in
this phase; the laptop uses PAT auth because OpenCode custom Ollama providers
send a static bearer API key.

## Manual Bootstrap Before Apply

1. Apply only `namespace.yaml`, `pocket-id-secrets.sealed.yaml`, and
   `pocket-id.yaml`, then create the first Pocket ID administrator at
   `https://id.thejeffer.net`. Pocket ID authenticates administrators with
   passkeys, so an initial administrator cannot be pre-created as a Kubernetes
   password secret.
2. Create a Pocket ID OIDC client named `tinyauth` with callback URL
   `https://auth.thejeffer.net/api/oauth/callback/pocketid`.
3. Create `tinyauth-credentials.sealed.yaml` using its client ID, secret, and
   no plaintext Secret is committed:

   ```sh
   kubectl create secret generic tinyauth-credentials \
     --namespace auth \
     --from-literal=client-id='<Pocket ID client ID>' \
     --from-literal=client-secret='<Pocket ID client secret>' \
     --dry-run=client -o yaml \
     | kubeseal --format yaml \
         --controller-name sealed-secrets-controller \
         --controller-namespace kube-system \
      > addrspace/apps/auth/tinyauth-credentials.sealed.yaml
   ```

4. Add `tinyauth-credentials.sealed.yaml` to `kustomization.yaml`. Tinyauth
   persists its cryptographically random session IDs in SQLite; v5.1.0 has no
   independent session-secret setting. Its secure cookie is scoped to
   `.thejeffer.net` from `TINYAUTH_APPURL`, so it is shared by all protected
   subdomains. Create a Pocket ID `media-users` group
   and add approved people to it. The current media apps require that group;
   future apps can require independent groups such as `dev-users`.
5. Install `jellyfin-plugin-sso` from
   the version pinned in `../media/jellyfin.yaml`. Create a separate Pocket ID
   client with callback URL
   `https://jellyfin.thejeffer.net/sso/OID/redirect/PocketID`, then configure
   the plugin API with issuer `https://id.thejeffer.net`, that client ID and
   secret, and an explicit user/group policy. Keep local Jellyfin accounts
   enabled for TV and mobile clients.
6. Sonarr and Radarr use Traefik forward-auth and set their native
   authentication mode to `External`; do not use "Disabled for Local
   Addresses". Their Services are ClusterIP-only and the single `/` ingress
   path covers their UI and API.

## Apply Order

The prior OAuth2 Proxy ingress owns `auth.thejeffer.net`, so it cannot coexist
with the Tinyauth ingress. After completing the bootstrap above, run this
during a maintenance window:

```sh
kubectl -n auth delete ingress oauth2-proxy
kubectl apply -k addrspace/apps
```

Verify a private browser session can access each protected hostname and that
Jellyfin native clients still use local login. Only then retire the obsolete
OAuth2 Proxy workload and its SealedSecrets:

```sh
kubectl -n auth delete deployment,service oauth2-proxy
kubectl -n auth delete sealedsecret oauth2-proxy-cookie oauth2-proxy-credentials
```

The Sonarr deployment enforces `External` authentication before each start;
verify that every Servarr ingress continues to use the same forward-auth
middleware and its Service remains ClusterIP-only.

## Jellyfin

See [Jellyfin browser SSO maintenance](jellyfin-sso-maintenance.md). Jellyfin
is intentionally excluded from Traefik forward-auth so native clients retain
local-account login.

## Seerr

Seerr does not support OIDC or trusted reverse-proxy identity headers. Its
Jellyfin password login calls Jellyfin's native password endpoint, so an
OIDC-only Jellyfin identity cannot use it. Use Jellyfin Quick Connect from the
Seerr login screen instead. Traefik forward-auth protects access to Seerr; it
does not create or select a Seerr user.
