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
- `auth-api` protects the Trellis image-to-3D API at
  `https://trellis.thejeffer.net`. The laptop uses an opaque PAT; the same
  service also accepts Pocket ID JWTs with the Trellis audience and scope.

The auth-gate implementation is mounted from `auth-gate.js` into the pinned
Node runtime image. It allows the documented TRELLIS routes (`GET /health`,
`GET /capabilities`, `POST /generate`, `POST /refine`, `POST /jobs`,
`GET /jobs/{id}`, `GET /jobs/{id}/result`, and `DELETE /jobs/{id}`), and
requires `trellis:generate` for each data request. CORS preflight is allowed
without a token only for those paths; no Ollama endpoints or other API methods
are exposed. Its token Secret is optional at pod startup; Pocket ID JWT
validation remains available without an opaque PAT Secret.

### Trellis API key

The existing laptop key was migrated without changing its plaintext value.
Only its SHA-256 hash is stored in the `auth/trellis-api-tokens` Secret, now
with the `trellis:generate` scope. Keep the plaintext in the laptop's local
secret store; never commit it. The current key may be moved from
`~/.config/opencode/ollama-api-key` to `~/.config/opencode/trellis-api-key`
without rotating it.

To provision an additional client, generate a distinct high-entropy token and
store only its SHA-256 hash in `auth/trellis-api-tokens`:

```sh
umask 077
export TRELLIS_API_KEY="$(openssl rand -hex 32)"
TOKEN_HASH="$(printf '%s' "$TRELLIS_API_KEY" | sha256sum | cut -d ' ' -f1)"
EXPIRES="$(date -u -d '+90 days' '+%Y-%m-%dT%H:%M:%SZ')"
TOKEN_FILE="$(mktemp)"
trap 'rm -f "$TOKEN_FILE"' EXIT
jq -n --arg hash "$TOKEN_HASH" --arg expires "$EXPIRES" \
  '{tokens:[{id:"trellis-laptop",subject:"ogle",name:"trellis-laptop",sha256:$hash,scopes:["trellis:generate"],expires:$expires}]}' \
  > "$TOKEN_FILE"
kubectl create secret generic trellis-api-tokens --namespace auth \
  --from-file=tokens.json="$TOKEN_FILE" --dry-run=client -o yaml \
  | kubeseal --format yaml \
      --controller-name sealed-secrets-controller \
      --controller-namespace kube-system \
  > addrspace/apps/auth/trellis-api-tokens.sealed.yaml
```

Add the resulting SealedSecret to `kustomization.yaml`, commit it, and deliver
`TRELLIS_API_KEY` through the local secret manager (for example, `pass`, `sops`,
or a protected shell environment). The auth-gate reads the mounted Secret for
each request. Revoke a token by removing its hash from the JSON, resealing, and
reconciling. Use separate IDs/hashes per client for individual revocation and
audit attribution.

Pocket ID JWTs use audience `https://trellis.thejeffer.net` and must carry
`trellis:generate`. The laptop PAT uses the same `Authorization: Bearer` header.
It is not a browser SSO cookie.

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
