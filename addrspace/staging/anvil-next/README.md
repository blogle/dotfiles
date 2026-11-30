# Anvil Next deployment staging

The rewrite runs in `anvil-next`. The incumbent runs in `anvil`.
`apps/anvil-next` currently serves the transitional deployment in `dotfiles`;
this staged overlay prepares the rewrite's own namespace, shared Nix store,
and database PVC. Render it without a cluster:

```sh
kubectl kustomize addrspace/staging/anvil-next
```

Before adding the overlay to Flux, pin the daemon Deployment image and
`ANVIL_SANDBOX_IMAGE` to the verified registry digests from the same rewrite
revision. Provision the `anvild-master-key` SealedSecret for `anvil-next`, and
onboard the GitHub App and model credentials over an authorized port-forward.
Existing SealedSecrets for `dotfiles` cannot be reused under a new namespace.

Run a bounded commission through the private Service to verify the cluster's
Agent Sandbox controller, shared Nix store and socket, signal path, and
workspace lifecycle. Move the public route and retire the transitional
workloads only after the canary passes. Flux has pruning disabled for the apps
layer, so removing the old overlay from that layer does not delete its objects.
