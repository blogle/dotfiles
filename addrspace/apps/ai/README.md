# Shared local inference

Ollama runs as one replica in the `ai` namespace. In-cluster consumers use
`http://ollama.ai.svc.cluster.local:11434`; laptop clients use
`https://ollama.thejeffer.net` through Traefik and the bearer-token
`auth-api` middleware. The API route is not protected by the browser SSO
redirect. The pod requests all three Titan V GPUs and uses `Recreate`, because a
rolling replacement could not schedule while the old pod held every GPU. Ollama
cloud features are disabled so requests remain local.

Ollama is used here for heterogeneous homelab inference. The Qwen 128K profile
is preloaded and pinned in VRAM to avoid cold-start model loads. Reconsider vLLM
or SGLang if sustained throughput, large concurrency, or production serving
features become dominant. Ollama currently owns all three GPUs and Kubernetes
GPU sharing is intentionally not configured. If another workload needs direct
GPU allocation, revisit that ownership model rather than bypassing scheduler
accounting.

## Versions and models

- Ollama 0.40.19, linux/amd64 image digest
  `sha256:7e8c7ba387b11b09dcce1eff1118b1ab433564ed263434a7730c209f2ee346f4`
- `qwen3.8-27b-128k`: general + agentic coding model, pinned in VRAM.
- `qwen3-embedding:0.6b`: used by Markdown Vault MCP.

The model sidecar deletes retired models, including Inkling and its 64K alias,
before pulling the required list. It then creates and preloads the Qwen alias
before marking the pod ready. The model files total about 17 GiB; the 40 GiB
claim retains space for future models. Check PVC usage after pulls. The aliases
share base model blobs. `/root/.ollama` is backed by the `ollama-models-zfs`
OpenEBS ZFS PVC (not a direct hostPath).

## Laptop access from OpenCode

Traefik forwards `/api` and `/v1` for `ollama.thejeffer.net` through the
`auth-api` middleware. The gate requires a bearer token and returns JSON 401s;
it does not redirect API clients through Pocket ID's browser login. A PAT is
stored as a SHA-256 hash in the optional Kubernetes Secret
`auth/ollama-api-tokens`; the plaintext is only for the laptop's OpenCode
process. See [auth README](../auth/README.md#ollama-api-token-bootstrap) for
minting and sealing instructions.

The existing global OpenCode config (`~/.config/opencode/opencode.json` on this
laptop) uses the v1 schema. Its provider entry is:

```jsonc
{
  "provider": {
    "ollama": {
      "name": "Ollama",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "https://ollama.thejeffer.net/v1",
        "apiKey": "<PAT stored in local OpenCode config>"
      },
      "models": {
        "qwen3.8-27b-128k": {
          "name": "Qwen3.8 27B (128K)",
          "limit": { "context": 131072, "output": 1024 },
          "tool_call": true
        }
      }
    }
  }
}
```

Store the PAT directly in `options.apiKey` in
`~/.config/opencode/opencode.json`. Keep that file private (mode `0600`); do not
commit the PAT or place it in a shell environment variable. The config example
above uses a placeholder, not a working credential.

OpenCode uses Ollama's `/api/tags` and `/api/show` endpoints for model discovery.
The embedding model remains available through Ollama's API but does not appear
as a chat model in OpenCode. The Qwen alias sets Ollama's context and
`num_batch` defaults because OpenAI-compatible requests cannot set `num_ctx`.
OpenCode should use the Qwen 128K alias; its model limit is 131,072 tokens and
the output limit is 1,024 tokens. The generic `OLLAMA_CONTEXT_LENGTH=12288`
remains a fallback for raw, unprofiled model names; the Qwen alias overrides it
with its tested context and batch configuration.

```sh
opencode run --model ollama/qwen3.8-27b-128k "Your prompt"
```

The node actually has about 48 GiB RAM, rather than the approximately 128 GiB
assumed by the initial specification, so the pod is limited to 32 GiB. The
40 GiB PVC is thin-provisioned on `rpool/safe/kubernetes`; operators must also
watch physical free space on the ZFS pool.

The host GPUs are Volta (compute capability 7.0). Ollama selects the CUDA 12
runner; Inkling's main model did not get a FlashAttention path on this multi-GPU
layout, while Qwen does. Benchmark claims from newer GPUs should not be assumed
to match local throughput. The chosen Qwen profile was measured with a 13K
prompt on all three TITAN Vs:

- Qwen3.8 at 128K with `num_batch=128` processed 13,217 prompt tokens at
  248 tokens/s and generated at 50 tokens/s. Raising it to 256K and reducing
  to `num_batch=32` reduced prompt throughput to about 37 tokens/s, so 128K is
  the better coding profile.

The base Qwen metadata advertises 262,144 tokens; that is the model limit, not
the runtime setting on this host. The Qwen 128K alias is configured with an
infinite keep-alive and is loaded by the model sidecar before it marks the pod
ready.

## GPU and observability

Titan V is compute capability 7.0. Ollama rejects its CUDA 13 runner for
that architecture and automatically selects its CUDA 12 runner; startup logs
must show three `NVIDIA TITAN V` devices using CUDA, not CPU.

DCGM Exporter uses the pinned NVIDIA 4.4.2-4.7.1 Ubuntu image at digest
`sha256:6b5975cdd430d05692c92137bb264938196ee9165e55205a0e31a5e89a9873ee`.
The newer 4.6.0-4.8.3 distroless image exited during DCGM initialization on this
NixOS/Volta host; the Ubuntu image was the smallest compatible adjustment.
ClickStack's OTel collector scrapes `dcgm-exporter` every 15 seconds and the
GPU metrics are available alongside Kubernetes workload metrics and Ollama pod
logs. Ollama has no verified native OTLP exporter or documented OTEL env-var
interface in this deployment, so it remains covered by collector logs and
Kubernetes/GPU metrics instead of invented application telemetry variables.
Request-body debug logging is disabled; prompts, responses, and embedding inputs
are not logged.

`maravexa/ollama-exporter` was evaluated but rejected for this deployment. It
is a new, single-maintainer project with low adoption, no signed release/SBOM
or image provenance, and an internally inconsistent build (`go 1.25.9` versus
a Go 1.22 Docker build). GPU, pod, health, logs, and `/api/ps` provide sufficient
initial coverage without making the core service depend on it.

## Operations

```sh
# API and models
kubectl -n ai exec deployment/ollama -c model-bootstrap -- \
  curl -fsS http://127.0.0.1:11434/api/version
kubectl -n ai exec deployment/ollama -c model-bootstrap -- \
  curl -fsS http://127.0.0.1:11434/api/tags
kubectl -n ai exec deployment/ollama -c model-bootstrap -- \
  curl -fsS http://127.0.0.1:11434/api/ps

# Pull an additional model into the persistent store.
kubectl -n ai exec deployment/ollama -c ollama -- ollama pull MODEL:TAG

# Explicitly unload the pinned Qwen model if VRAM needs to be reclaimed.
kubectl -n ai exec deployment/ollama -c model-bootstrap -- \
  curl -fsS -X POST http://127.0.0.1:11434/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen3.8-27b-128k","keep_alive":0}'

# Logs and GPU telemetry
kubectl -n ai logs deployment/ollama -c ollama
kubectl -n ai logs deployment/ollama -c model-bootstrap
kubectl get --raw \
  '/api/v1/namespaces/kube-system/services/http:dcgm-exporter:9400/proxy/metrics'
kubectl -n kube-system logs daemonset/dcgm-exporter

# Recreate is safe with the all-GPU allocation.
kubectl -n ai rollout restart deployment/ollama
kubectl -n ai rollout status deployment/ollama --timeout=30m
```

The NixOS NVIDIA device plugin uses CDI. Plugin-generated CDI hooks assume
`/usr/bin/nvidia-ctk`, so the host configuration and the plugin init container
provide that stable FHS symlink to the Nix-store binary before registration.

## Validation record (2026-08-11)

- The pod was allocated `nvidia.com/gpu: 3`; Ollama discovered three 11.8 GiB
  Titan Vs and selected its CUDA 12 compute library for all three.
- Ollama selected one GPU per fitting model and fully offloaded every layer.
  With all three models resident, DCGM reported approximately 6,620 MiB for
  Qwen on GPU 2, 3,980 MiB for Phi on GPU 0, and 6,216 MiB for embeddings on
  GPU 1. `OLLAMA_SCHED_SPREAD=false` did not force a small model across GPUs.
- Qwen generated 128 tokens at 57.72 tokens/s. A cold reload after eviction
  took 15.40 seconds. Phi generated 128 reasoning tokens at 84.22 tokens/s
  with a 10.84-second cold load.
- Native batched embeddings returned eight 1,024-dimensional vectors in
  0.692 seconds. The OpenAI-compatible chat and embeddings APIs also passed.
- Qwen, Phi, and the embedding model coexisted. After five idle minutes Qwen
  and Phi disappeared from `/api/ps`; DCGM showed their GPUs return to 32 MiB
  and 0 MiB used. A later request transparently reloaded Qwen.
- The forced Markdown Vault rebuild embedded 18,222 chunks in 3,479 seconds
  (57m59s), about 3.1 times faster than the previous approximately three-hour
  CPU/FastEmbed run. The client currently hardcodes batches of four; DCGM
  showed one Titan V at 100% and about 6.2 GiB during the rebuild. FTS,
  semantic, and hybrid searches all returned results afterward.
- This validation record predates the current model list; do not use historical
  Qwen/Phi numbers as current performance guarantees.
- A pod-template rollout completed in 53 seconds. Deployment events showed
  the old replica scaled to zero before the new pod was created, so the
  all-GPU allocation did not deadlock. The replacement found 11 existing
  blobs, retained all three model digests and 9.7 GiB store size, and performed
  no model downloads.
- The Grafana dashboard and PrometheusRule definitions are removed from Git;
  they remain in the cluster until ClickStack is verified and the targeted
  cleanup is performed. Validate GPU metrics and Ollama log resource metadata
  in ClickStack before manually retiring the existing stack.
