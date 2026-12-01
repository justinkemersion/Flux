---
title: Installation
description: Install the Flux CLI, set environment variables, and verify login.
section: getting-started
---

# Installation

You need **Node.js 20 or newer** and **curl**. The installer writes one self-contained JavaScript file. It does not install this repository, pnpm, or npm packages. The CLI then talks to the Flux **control plane API** using an API token you create in the dashboard.

## What you will learn

- How to install `flux` on Linux/macOS
- Which environment variables the CLI expects
- How to confirm authentication

## The idea

The CLI is the primary operator surface for **create**, **push**, **list**, lifecycle, and dumps. It is not a replacement for reading how **engines** and **Service URLs** work—but you need it on your machine before the rest of the getting-started path is meaningful.

## How it works

1. Run the installer. It checks that `node` is 20 or newer, downloads the CLI, and writes `~/.local/bin/flux` only after the download checks pass. Running it again replaces that file the same way.
2. Export `FLUX_API_BASE` pointing at your dashboard origin + `/api` (no trailing slash).
3. Export `FLUX_API_TOKEN` from **Settings → API keys** in the dashboard.
4. Run `flux login` to verify.

### Install

```bash
curl -sL https://flux.vsl-base.com/install | bash

# Optional target directory:
# curl -sL https://flux.vsl-base.com/install | bash -s /usr/local/bin
```

The script is `GET /install`. It downloads `GET /api/install/cli` (or `FLUX_INSTALL_CLI_URL`, if you set that to another `http://` or `https://` URL). A non-200 response, a short or truncated body, a missing `#!/usr/bin/env node` first line, a missing `X-Flux-Cli-Sha256` header, or a checksum mismatch stops the install and leaves any existing `flux` file in place. The file is a CommonJS build with the Flux workspace packages included. Node runs it through the `#!/usr/bin/env node` shebang.

Docker over SSH (`DOCKER_HOST=ssh://…`) is not included: the native `ssh2` module cannot be shipped in that file. Commands that talk to the control plane do not need it. A local Docker socket does not need it either.

Ensure `flux` is on your `PATH` (for example `export PATH="$HOME/.local/bin:$PATH"`). The installer prints that line when the directory is missing from `PATH`.

### Environment

```bash
export FLUX_API_BASE="https://flux.vsl-base.com/api"
export FLUX_API_TOKEN="flx_live_…"
```

Self-hosted: set `FLUX_API_BASE` to **your** dashboard API origin.

### Verify

```bash
flux login
```

### Updating the CLI

Re-run the same installer after a platform release. `flux --version` prints the package version on the first line and `commit <git sha>` on the second. That commit is the one embedded when the file was built. `flux version --json` prints the same values plus provenance status.

```bash
curl -sL https://flux.vsl-base.com/install | bash
flux db --help   # confirm new subcommands (e.g. db password)
```

If you develop Flux from a git checkout and **`flux`** is linked to **`packages/cli/dist/index.cjs`**, rebuild after pulling:

```bash
cd /path/to/flux
git pull
pnpm --filter @flux/cli run build
flux version --json   # expect provenanceStatus: verified
```

Forgetting the rebuild used to mean silently running the previous commit's logic. The CLI now
embeds the commit it was built from and **refuses** production-mutating commands (`push`,
`migrate`, `db-reset`, `db restore`, `nuke`, `reap`) when that commit no longer matches the
checkout. See [CLI build provenance](../../CLI-BUILD-PROVENANCE.md).

Until **`flux db password`** exists locally, v1 operators can paste the password with:

```bash
flux project credentials <slug> --hash <hash> --field postgres.password
```

## Example

```bash
flux --help
flux list
```

For commands that target an **existing** project (for example **`flux push`**), the CLI expects **`--project <slug>`** and **`--hash <7hex>`** taken from your **`flux list`** row, unless **`flux.json`** supplies them—see [Create a project](/docs/getting-started/create-project) and [Configuration](/docs/reference/config).

## Next steps

- [Create a project](/docs/getting-started/create-project)
