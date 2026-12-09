# Lobby deployment

| Target | Global Worker | Aliyun entry | Cloud Assistant user |
| --- | --- | --- | --- |
| Production | `https://game-lobby.qiuh23.workers.dev` | `https://magical-athlete-online.cn` | `game-lobby-deploy` |
| Shared preview | `https://game-lobby-preview.qiuh23.workers.dev` | `http://115.29.188.62:8088` | `game-lobby-preview-deploy` |

The production apex serves static files directly from Nginx. The game links remain on their edition-specific origins. The Global Worker serves a versioned static asset inventory, with response headers supplied by `_headers`. [Cloudflare Static Assets](https://developers.cloudflare.com/workers/static-assets/), [custom headers](https://developers.cloudflare.com/workers/static-assets/headers/).

The CN HTTP preview checks hosting, release identity, assets, and headers. The browser lobby recognizes its configured HTTPS origin and loopback addresses. Use `npm run preview:cn` on loopback for interactive CN preview. Changing `ALIYUN_PREVIEW_ORIGIN` alone changes the deployment probe address.

## Prepare ECS

Use a reviewed, root-controlled checkout on an ECS host with the Cloud Assistant agent, Python 3.12+, GNU core utilities, `flock`, `curl`, `visudo`, and Node 24+ at `/opt/node/bin/node`. The Nginx setup also needs `envsubst` for the preview template, an active `nginx` service using the `www-data` group, and a valid Let's Encrypt certificate for the apex. Nginx serves ACME webroot challenges from `/var/lib/letsencrypt`.

```sh
sudo bash scripts/deploy/install-ci.sh
sudo env APEX_DOMAIN=magical-athlete-online.cn PUBLIC_IP=115.29.188.62 PREVIEW_PORT=8088 \
  bash scripts/deploy/install-ci.sh --switch-nginx
```

The first command configures the two system users, sudo policy, and release roots. The second seeds a ready CN release when needed and switches the Nginx vhosts after a config check. Use `PUBLIC_IP` to enable the dedicated preview listener. Set `ALIYUN_PREVIEW_ORIGIN` in the GitHub `preview` environment if public routing differs from the default. To change the production apex, align `lobby/config.json`, `deploy/entries.json`, DNS, and the certificate before publishing.

The installer backs up changed vhost files and symlinks under `/var/backups/game-lobby-nginx/` and restores their configuration if cutover fails. A legacy lobby proxy inside a shared Nginx file needs to be split into a dedicated vhost before switching. Production probes use TLS with the apex hostname and loopback via `curl --resolve`.

## Configure GitHub and cloud authorization

1. Create GitHub environments named `preview` and `production`. Protect `main`, restrict production deployments to `main`, and configure environment reviewers for preview, including the same-repository PR authorization probe. Review workflow changes alongside the source changes before approving a PR probe.
2. Create an Aliyun RAM OIDC provider for issuer `https://token.actions.githubusercontent.com` and audience `sts.aliyuncs.com`. Use separate roles and bind the subjects to `repo:qiuh23/game-lobby:environment:preview` and `repo:qiuh23/game-lobby:environment:production`. Limit each role to Cloud Assistant execution and result reads for the intended ECS instance. Apply `StringEquals` on `ecs:CommandRunAs` to the exact OS user from the table. Omitting `Username` defaults to root on Linux, so the username condition is part of the trust boundary. [Cloud Assistant RAM controls](https://www.alibabacloud.com/help/en/ecs/user-guide/use-ram-to-implement-permission-control), [run Cloud Assistant as a regular user](https://www.alibabacloud.com/help/en/ecs/user-guide/run-cloud-assistant-commands-as-a-regular-user).
3. Set `ALIYUN_ROLE_ARN`, `ALIYUN_OIDC_PROVIDER_ARN`, `ALIYUN_REGION_ID`, `ALIYUN_INSTANCE_ID`, and `CLOUDFLARE_ACCOUNT_ID` in each environment. Set `CLOUDFLARE_API_TOKEN` as an environment secret with the Workers deployment permissions for that account. Enable the account's `workers.dev` subdomain.
4. Set the repository variable `AUTO_DEPLOY_BOOTSTRAP_VERIFY=true`. Dispatch **Deployment authorization check** from `main` for each target. The probe runs `id -un` under the target's Cloud Assistant identity. Disable the variable after the checks pass.
5. Enable `AUTO_DEPLOY_ENABLED=true`. Run **Checks** through a push to `main` or an open PR. A maintainer can dispatch **Deploy checked lobby** from `main` with a current successful `checks_run_id`. A fork release requires the maintainer to review the exact commit and explicitly set `allow_fork_preview`.

## How a checked release publishes

**Checks** builds both editions on Linux with Node 24 and uploads an Aliyun bundle and a Worker asset ZIP named by commit. The deploy workflow loads scripts from `main`, then binds the exact artifact IDs and SHA-256 digests to the successful Checks run, repository, head commit, and PR when applicable. The gate rechecks eligibility after the per-target queue. The deployment runs installed host tools and a fixed Wrangler configuration. The downloaded HTML, CSS, browser modules, and artwork are published as public assets.

ECS verifies both the downloaded ZIP and its tarball sidecar. It validates the archive paths and CN metadata before atomically switching `current` to a ready release. The Global deployment records the prior full-traffic Worker version before uploading. Verification checks both public releases, including their build and deployment metadata, edition, assets, JavaScript MIME, caching headers, and a 404 for `/release.json`. A verified pair appears in the Actions summary. Successful runs delete their consumed artifacts. Failed runs retain them until expiry.

## Roll back

The workflow restores the previous ECS release and, when recorded, the previous Cloudflare version after a partial failure. The ECS rollback request applies only to that workflow run's active release. If there is no earlier ECS release, it removes that run's first activation pointer. A first-time Worker has no prior version to restore. If that deployment reached Cloudflare before a later failure, use the Workers dashboard to review it and either complete a fresh paired deployment or deliberately disable the failed Worker.

For manual ECS rollback, run the installed script with the target as root.

```sh
sudo env DEPLOY_TARGET=production bash /usr/local/lib/game-lobby-deploy/rollback.sh
# Set DEPLOY_TARGET=preview for the preview vhost.
```

Use the corresponding Worker’s Deployments view to restore its recorded version. Check `/deployment.json` and `/build-info.json` on both entries after a manual paired rollback. To undo the Nginx cutover itself, restore the backed-up vhost files and symlinks, then run `nginx -t` before reloading the service.
