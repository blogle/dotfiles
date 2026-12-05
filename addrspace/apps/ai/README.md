# TRELLIS.2 image-to-3D API

`trellis` runs the `pwilkin/trellis.cpp` v0.8.1 HTTP server on nandstorm. It
uses one Titan V, the CUDA 12 bundle built for Volta (compute capability 7.0),
and Q8 GGUF weights from the pinned Hugging Face revision
`a57397bd3d351599d9729fc144b3f87c3f87d65b`. Model and runtime files live on
the independent 24 GiB `trellis-data-zfs` retained PVC.

The server defaults to resolution 512 for the Titan V's 12 GiB of VRAM. A
single image request completed in about 93 seconds in the initial test. This is
not a throughput guarantee; the API is synchronous and should be called
serially. Higher resolutions need separate VRAM/quality testing.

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

`GET /health` returns `ok`. `POST /generate` accepts `multipart/form-data`:

- required `image` file part (PNG or JPEG)
- optional `resolution` text field (`512`, `1024`, or `1536`)
- optional `seed` text field

It returns a binary GLB (`Content-Type: model/gltf-binary`). Example:

```sh
curl --fail --show-error --max-time 1800 \
  -H "Authorization: Bearer ${TRELLIS_API_KEY}" \
  -F image=@object.png \
  -F resolution=512 \
  https://trellis.thejeffer.net/generate \
  -o object.glb
```

The service doesn't retain outputs; save the response locally. The returned
GLB imports into Blender 4.0+ and can be loaded in Three.js with
`GLTFLoader`. It uses `EXT_texture_webp`. Single-image generation invents
unseen surfaces; use multiple references or clean up the result in Blender when
backside accuracy matters.

Keep the token out of shell history, source control, and logs. The API gate
allows only `GET /health` and `POST /generate`; it rejects other paths and
methods. API errors are JSON responses, not browser login redirects.

## Operations

```sh
kubectl -n ai get pods,pvc,svc,ingress
kubectl -n ai logs deployment/trellis -c trellis
kubectl -n ai logs deployment/trellis -c fetch-runtime-and-models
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
- Sample `POST /generate` at resolution 512: HTTP 200 in 92.85 seconds,
  returned a 5,708,548-byte glTF 2.0 GLB with one mesh, one material, and a
  1024×1024 texture atlas.
- DCGM observed 100% GPU utilization during generation.
