# Public npm release

The npm registry is the record of what is published. The Publish workflow
releases `@butshouldwe/oxlint-config` from the public export repository only.
It never runs an interactive `npm publish`, and no npm write token exists
anywhere in the pipeline.

This repository exports to `github.com/butshouldwe/oxlint-config`. Only that
public repository can complete a trusted publish, because npm provenance
requires a public source and an OIDC identity.

## Protect the release environment

1. Verify that `github.com/butshouldwe/oxlint-config` is public. GitHub Actions
   cannot generate npm provenance from a private repository.
2. In that repository, Settings > Environments, create `npm-release`. Add the
   release approver's GitHub account as a required reviewer.
3. Stop if the repository plan cannot enforce a required reviewer. Naming an
   environment in the workflow does not enforce approval.
4. Set deployment branches to selected branches and allow only `main`. Disable
   administrator bypass. Leave "prevent self-review" off only if the same
   maintainer must dispatch and approve.
5. Check repository, organization, and environment secrets. Do not store or
   pass `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or any other npm write token.
6. Record what the environment enforces and keep the readback with the
   release:

   ```
   gh api repos/butshouldwe/oxlint-config/environments/npm-release \
     --jq '{protection_rules, deployment_branch_policy}'
   ```

   The readback must show a required reviewer and `main` as the only
   deployment branch. Then the first real dispatch must be seen waiting: the
   publish job's deployment stays pending until a reviewer approves it. If it
   starts without waiting, stop and fix the protection. That first run's log
   is also the transcript for the OIDC path: the `id-token: write` permission,
   the OIDC exchange, and the provenance attestation.

## Configure the trusted publisher

A package must exist on npm before its trusted publisher can be configured.
`@butshouldwe/oxlint-config` exists at 0.2.1, so this step applies now.

1. On npmjs.com, open the package settings for `@butshouldwe/oxlint-config`
   as a maintainer.
2. Add a trusted publisher: repository `butshouldwe/oxlint-config`, workflow
   file `publish.yml`, environment `npm-release`, publish allowed, stage
   publish off.
3. A new trusted-publisher configuration must complete its first real publish
   within 48 hours. If it expires, remove it and add it again.

## Inspect a dry run

1. Dispatch **Publish** from `main` of the public repository with
   `dry_run: true`. Confirm the source commit and that every build step passes.
   The build job has no OIDC permission. A dry run neither publishes nor
   proves publish authorization.
2. Download the `npm-release` artifact. Extract it into an empty directory and
   read `manifest.json` and `SHA256SUMS`. Compare the package name and version
   with the approved release.
3. Run `sha256sum -c SHA256SUMS` in that directory, then inspect the tarball
   with `tar -tzf`. Stop on a checksum failure, an unexpected file, or a host
   path. Use exactly the checked tarball; do not repack it.

## Publish

1. Dispatch **Publish** from `main` with `dry_run: false`. The publish job
   waits for the `npm-release` reviewer's approval.
2. Approve the deployment only after reading the dry run from the same commit.
3. The job publishes the exact checked tarball with `--provenance` and then
   reads the version back anonymously from the public registry. A rerun is
   safe: a version already visible with identical bytes is skipped and the
   skip is reported.

## Rules

- Forgejo CI verifies but never publishes. The GitHub Publish workflow
  is the only release lane.
- A published version is never overwritten. A correction is a new version.
- The release version comes from `package.json` on `main`. Nothing rewrites it
  during the run.
- `publishConfig` declares `access: public` and never pins a registry; the
  release script refuses a pinned registry so the workflow target cannot be
  bypassed.
