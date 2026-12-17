# TRELLIS.2 image-to-3D API

`trellis` runs `pwilkin/trellis.cpp` (MIT) from upstream commit
`7c600c64b547fddb989c66df0b1cb045add788ed`. The runtime is built by the
[`blogle/trellis-builds`](https://github.com/blogle/trellis-builds) supply
chain — never a fork, always a pinned upstream commit — and published as a
checksummed release asset. The `fetch-runtime` init container downloads that
pinned release, verifies its SHA-256, and installs it under
`/trellis/runtime/<commit>/` on the data volume; the stock NVIDIA CUDA
container runs it. Upgrades are deliberate pin bumps to another
`upstream-<commit>` release. `fetch-models` downloads the Q8 GGUF weights from
the pinned Hugging Face revision `a57397bd3d351599d9729fc144b3f87c3f87d65b`.
Runtime and model files live on the independent 24 GiB `trellis-data-zfs`
retained PVC.

Pass generation options such as resolution from the client; the deployment
sets no request defaults (the upstream server default applies when a field is
omitted). A single-image 512 request completed in about 93
seconds in the initial test; multi-view, refinement, higher resolutions, or
face targets can take longer. The worker processes one job at a time.

## API and authentication

In-cluster URL:

```text
http://trellis.ai.svc.cluster.local:8080
```

External URL:

```text
https://trellis.thejeffer.net
```

The external ingress uses Traefik's `auth-api` forward-auth middleware. Send
the existing Ollama API key as a bearer token; its plaintext is unchanged, but
the key is now scoped to `trellis:generate` in the `auth/trellis-api-tokens`
Secret. Store the key in `~/.config/opencode/trellis-api-key` with mode `0600`
and load it into the request environment without printing it:

```sh
export TRELLIS_API_KEY="$(< ~/.config/opencode/trellis-api-key)"
```

All documented upstream routes are exposed through the authenticated ingress:

| Method and path | Contract |
| --- | --- |
| `GET /health` | Plain-text `ok`. |
| `GET /capabilities` | JSON feature flags, including `{"multiview":true}`. |
| `POST /generate` | Synchronous image-to-GLB request. |
| `POST /refine` | Synchronous mesh refinement request. |
| `POST /jobs` | Enqueue a generate/refine task; `task=refine` selects refinement; returns `202` with job ID/status/position. Invalid fields return `400` immediately. |
| `GET /jobs/{id}` | Read job status. |
| `GET /jobs/{id}/result` | Download completed GLB; returns `409` while queued/running. |
| `DELETE /jobs/{id}` | Cancel a queued job or free a finished job; returns `409` while running. |

Every data route requires the `trellis:generate` bearer-token scope. CORS
`OPTIONS` preflight is unauthenticated only for the listed paths. Unknown paths
and unsupported method/path combinations are rejected by the auth gate.

Inspect the live capability flags with:

```sh
curl --fail --show-error \
  -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
  https://trellis.thejeffer.net/capabilities
```

### Generate and refine fields

`POST /generate`, `POST /refine`, and `POST /jobs` accept
`multipart/form-data`. Generation requires an `image` file part. Refinement
requires a `mesh` part (GLB or OBJ) and one or more `image` parts. Supported
fields include:

- `seed`
- `resolution`: `512`, `1024`, or `1536`. Pass the desired value on each
  request; if omitted, the upstream server chooses its own default.
- `bg_removal`: `threshold` or `birefnet`
- `faces`: QEM face target `>= 1000` or `auto`
- Multi-view: repeat the `image` part and provide one `azimuths` value per
  image; optional `elevations`, `blend_temp`, `front_axis`, and `yaw_offset`
- Refinement: `refine_coords` (`auto`, `encoder`, or `voxel`) and
  `restore_transform` (`on` or `off`)
- Additional deployed TRELLIS controls: `uv` (`xatlas` or `box`), `band`
  (narrow-band remesh width), `atlas` (texture atlas pixels or `auto`), and
  `webp` (`on` or `off`). Pixal3D-specific modes are not provisioned because
  their weights are not present.

Synchronous `/generate` and `/refine` hold the connection open for the full
generation and can exceed proxy/client timeouts (up to 20 minutes at resolution
1024). Prefer `/jobs` for long or remote requests: submit once, poll
`GET /jobs/{id}`, then fetch the result with `GET /jobs/{id}/result`. Completed
jobs are retained for 60 minutes. GLB responses use
`Content-Type: model/gltf-binary`.

Example synchronous request:

```sh
curl --fail --show-error --max-time 1800 \
  -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
  -F image=@object.png \
  -F resolution=512 \
  https://trellis.thejeffer.net/generate \
  -o object.glb
```

Example asynchronous request:

```sh
job_id="$(
  curl --fail --show-error \
    -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
    -F image=@object.png \
    -F resolution=512 \
    https://trellis.thejeffer.net/jobs \
  | jq -r .id
)"

curl --fail --show-error \
  -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
  "https://trellis.thejeffer.net/jobs/${job_id}"

curl --fail --show-error \
  -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
  "https://trellis.thejeffer.net/jobs/${job_id}/result" \
  -o object.glb
```

Synchronous responses are not retained; job results are retained for 60 minutes.
Save outputs locally before that retention expires. The returned GLB imports
into Blender 4.0+ and can be loaded in Three.js with
`GLTFLoader`. It uses `EXT_texture_webp`. Single-image generation invents
unseen surfaces; use multiple references or clean up the result in Blender when
backside accuracy matters.

Keep the token out of shell history, source control, and logs. The API gate
allows only the upstream routes listed above; it rejects other paths and
methods. API errors are JSON responses, not browser login redirects.

## Operations

```sh
kubectl -n ai get pods,pvc,svc,ingress
kubectl -n ai logs deployment/trellis -c trellis
kubectl -n ai logs deployment/trellis -c fetch-models
kubectl -n ai port-forward service/trellis 8080:8080
```

Ollama is deprecated and removed from the active app manifests; its model PVC
is retained and untouched for now. The service requests one GPU and uses
`Recreate`, so a replacement does not require a second GPU allocation. The
auth token's existing hash is preserved while its scope is migrated from
`ollama:invoke` to `trellis:generate`.

## Validation record

- Titan V detected by CUDA: compute capability 7.0, 12,050 MiB VRAM.
- `GET /health`: `ok`.
- Previous v0.8.1 deployment baseline, `POST /generate` at resolution 512:
  HTTP 200 in 92.85 seconds,
  returned a 5,708,548-byte glTF 2.0 GLB with one mesh, one material, and a
  1024×1024 texture atlas.
- Pinned-source build smoke-tested on nandstorm in an isolated pod using a
  copy-on-write clone of the model PVC: `/health` returned `ok`,
  `/capabilities` reported `multiview: true`, and `/generate` returned a valid
  4,182,652-byte GLB. An async `/jobs` generation completed in 92.9 seconds;
  its result endpoint returned a valid 4,726,828-byte GLB and deletion returned
  `200`. Unknown job IDs returned `404`; invalid generate/refine/job requests
  returned `400`.
- Deployed build validated through the external authenticated ingress:
  `/health` `ok`, `/capabilities` `{"multiview":true}`, `/generate` and
  `/refine` returned valid GLBs (5,277,944 and 5,380,172 bytes), and the async
  `/jobs` lifecycle returned `202` → `done` → result GLB → delete `200`.
  Client-supplied `seed`, `resolution`, and `faces` were observed unchanged in
  the server logs. CORS preflight returns `204` with `Authorization` allowed
  on every documented route.
- DCGM observed 100% GPU utilization during generation.
