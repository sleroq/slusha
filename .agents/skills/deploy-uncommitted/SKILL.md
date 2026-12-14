---
name: deploy-uncommitted
description: Deploy the current working tree without committing or pushing Git changes. Use for Slusha redeploys to div with a local Nix flake override and an OCI image push to div's private registry.
---

# Deploy uncommitted changes

Read the dotfiles root and target `AGENTS.md`. Deploy only the requested app and host configuration; don't update unrelated inputs, rewrite lock files, or commit or push Git changes. Publishing an app image to the host's private registry is separate from pushing Git.

## Snapshot Slusha

- Use `~/develop/slusha` and `~/develop/dotfiles`. Check that `hosts/div/default.nix` imports `./slusha.nix` and deploy only the intended dotfiles changes. Don't switch from the old `deploy/slusha-div` checkout.
- Check `ssh -o BatchMode=yes -o ConnectTimeout=5 div true` before deploying. If it fails, follow the root Tailscale instructions (`a9d4` for `div`; ask the user if Tailscale is stopped).
- Inspect `git status --short`, `git diff HEAD --check`, and untracked files in both checkouts. A Git flake sees tracked edits, including unstaged edits, but omits untracked files. Use `git add -N -- <paths>` only for reviewed new deployment files, including migrations. Exclude local `.agents` config, credentials, and build artifacts. Check that the store snapshot contains every intended file and matches the working tree; compare against the previous snapshot when available.

Run these blocks in the same Bash shell.

```bash
set -euo pipefail
app=$(cd ~/develop/slusha && pwd -P)
infra="$HOME/develop/dotfiles"
src=$(nix flake prefetch --json "git+file://$app" | jq -er .storePath)
(cd "$app" && bun run check && bun run lint)
```

Run targeted tests for the changes. Use the same `src` for Nix and OCI so working-tree edits during a build don't change what ships.

## Build and switch

Dry-activate first and stop if it would change unrelated services. Nix builds on `div`; use the Linux Docker engine for the `linux/amd64` image. Record the current system generation and running link-reader digest before switching.

```bash
rebuild() {
  nix run nixpkgs#nixos-rebuild -- "$1" --flake "$infra#div" \
    --override-input slusha "path:$src" --no-write-lock-file \
    --build-host div --target-host div --no-reexec
}
rebuild dry-activate
```

After a successful dry activation, publish through a temporary SSH tunnel. The registry reuses unchanged layers; don't use `docker save | gzip` or expose another registry port.

```bash
docker build --platform linux/amd64 -t slusha:div-deploy "$src"
(
  dir=$(mktemp -d)
  trap 'ssh -S "$dir/ssh" -O exit div >/dev/null 2>&1 || true; rmdir "$dir"' EXIT
  ssh -M -S "$dir/ssh" -o ExitOnForwardFailure=yes -fNT \
    -L 127.0.0.1:15001:127.0.0.1:5000 div
  docker tag slusha:div-deploy localhost:15001/slusha:link-reader
  docker push localhost:15001/slusha:link-reader
)
```

Record the push's `sha256` digest. On `div`, `podman pull div.capybara-menkent.ts.net:5000/slusha@<digest>` and tag that image as `div.capybara-menkent.ts.net:5000/slusha:link-reader`. Then run `rebuild switch` and restart `podman-slusha-link-reader` on `div`; a tag change alone doesn't restart the container.

## Verify

- Confirm `/run/current-system` is the new generation, both services are active, `slusha` isn't restart-looping, and `podman inspect slusha-link-reader --format '{{.ImageDigest}}'` equals the published digest.
- Check `https://slusha.cum.army/healthz` and request `/` with `Accept: text/html`. Check link-reader `/healthz` as `slusha` over `/var/lib/slusha-link-reader/reader.sock`. Smoke-test the affected behavior without posting to a live chat unless asked.
- If activation times out, check the remote generation and health before retrying. If rollback is needed, restore the previous NixOS generation and point the registry tag back to the previous image digest before restarting the link-reader. Rolling back NixOS alone doesn't revert the registry tag.
- Report what is live, what was verified, and any omitted files or blockers.
