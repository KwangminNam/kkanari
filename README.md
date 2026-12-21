# kkanari

**English** · [한국어](README.ko.md)

> ⚠️ **Work in progress.** kkanari is not released yet and is **not published to npm**. APIs, package names and config fields may still change. Do not use it in production yet.
>
> CLI messages and most documentation are currently in Korean only. English output is planned.

<p align="center">
  <img src="docs/media/kkanari-ui-demo.gif" width="320" alt="kkanari ui: raising a canary from 10% to 50%, then an injected error triggers an automatic rollback">
  <br>
  <sub>Recorded on a real AWS test account. Subtitles in Korean. <a href="docs/media/kkanari-ui-demo.mp4">MP4 (1080×1920)</a></sub>
</p>

Canary deployments for static frontends on AWS. Ship a new build to 5% of visitors, watch the error rate, then roll forward or back — within about a minute, without rebuilding and without cache invalidation.

kkanari uses only S3, CloudFront, CloudFront Functions and CloudFront KeyValueStore. There are no servers or containers to run.

```bash
kkanari deploy            # build → upload → serve to 5% first
kkanari set 25            # change the ratio. All visitors within ~1 min, no rebuild
kkanari promote           # everyone gets the new build
kkanari rollback          # stop the canary
kkanari revert            # go back to the previous stable after a promote
```

> **About the name.** *Kkanari* (까나리) is a small fish used to make *kkanari-aekjeot*, a Korean fish sauce you add a little at a time while tasting. That is what a canary release does. It also sounds like "canary".

## How it works

1. Every build is uploaded to its own folder (`releases/<id>/`). Folders never change after upload.
2. A CloudFront Function rewrites the request path to a release folder **before the cache lookup**.
3. "Which release, and how many percent" lives in a single CloudFront KeyValueStore value.

Changing the ratio, promoting and rolling back are all just an edit to that one value. Each release has its own paths, so the CDN cache splits by itself, nothing needs invalidating, and a new HTML page only ever references assets from its own release.

Visitors stay on one release (sticky via a cookie, with a deterministic fallback when cookies are blocked). Search bots and paths like `/robots.txt` always get the stable release.

## What works

kkanari works with any frontend that builds to static files and is served from S3 through CloudFront.

| | |
|---|---|
| Supported | Vite apps (React, Vue, Svelte, Solid, plain TS — via the Vite plugin), Next.js `output: 'export'` (via a config helper), other static builds by setting the asset base path yourself |
| Infrastructure | Your own S3 + CloudFront, managed by Terraform, CloudFormation, or the console |
| Not supported | Server-rendered apps (Next.js SSR / Server Actions / ISR, Nuxt SSR, SvelteKit or Remix servers), Amplify Hosting, Vercel, HTML rendered by a backend, service workers that cache HTML, Lambda@Edge on viewer events |

## Status

**Verified on a real AWS account** (Seoul region, 2026-12-20):

- deploy, ratio changes, promote, rollback and revert start reaching visitors in about 15 seconds and reach all of them within about a minute (edge nodes pick up the change at slightly different times)
- a local control screen (`kkanari ui`): changing the ratio there moved the measured split to 49–53% of 400 simulated visitors, and an injected 5% error rate showed up as a failed check and then an automatic rollback
- a 50% canary measured 47.3% over 400 simulated visitors; the cache did not split per visitor
- automatic progression 10% → 30% → stable with no human step
- automatic rollback of a release with a 5% error rate, on the first check (also with CloudWatch metrics as the source)
- **zero Terraform drift** after more than ten deploys, rollbacks and promotes
- the CloudFormation quick-start template deploys and serves traffic

Testing on real AWS found bugs that the local test suite missed, including two security issues first raised by an external review. All are fixed. One of them, an `await` placement that CloudFront's JavaScript runtime rejects, made every request return 503. Details: [docs/poc-checklist.md](docs/poc-checklist.md).

**Not verified yet**: the Sentry and Datadog metric providers, the GitHub Actions workflows, real browsers (back/forward cache, mobile Safari), frameworks other than plain Vite and Next.js static export.

363 local tests pass.

## Quick start (new project)

We followed these exact steps with a fresh React (Vite) app and deployed it to real AWS on 2026-12-20. The timings below come from that run.

If your app already runs on S3 + CloudFront, follow [docs/adoption.md](docs/adoption.md) instead. These steps create a **new** bucket and a **new** CloudFront distribution.

### 0. Prerequisites

**Required**

- Node 20+
- AWS credentials that the AWS SDK can read (`aws configure`, `AWS_PROFILE`, SSO, environment variables, …)
- pnpm, only for building kkanari from source. You won't need it once kkanari is on npm

**Once, for the initial setup**

- Permission to create the infrastructure (CloudFormation, S3, CloudFront, IAM). Day-to-day deploys and rollbacks need much narrower permissions. On a team, an infra owner can do step 3 alone

**Nice to have**

- AWS CLI v2, used for step 3 (creating the stack) and for looking up the site address. Without it, upload the template file in the CloudFormation console instead
- git. With git, release names are commit hashes (`7adc3a8`), which are easy to recognize. Uncommitted changes add a fingerprint (`7adc3a8-3f2a1c`). Without git, the deploy time becomes the name (`r20261220-213455`)

### 1. Install kkanari (from source)

kkanari is not on npm yet, so build this repository and install the packed tarballs.

```bash
git clone https://github.com/KwangminNam/kkanari.git
cd kkanari
pnpm install && pnpm build
mkdir -p /tmp/kkanari-pkgs
for p in edge cli vite runtime next; do (cd packages/$p && pnpm pack --pack-destination /tmp/kkanari-pkgs); done
```

In your app folder:

```bash
# the CLI depends on @kkanari/edge, so install it in the same command
npm install -D /tmp/kkanari-pkgs/kkanari-edge-0.1.0.tgz \
               /tmp/kkanari-pkgs/kkanari-cli-0.1.0.tgz \
               /tmp/kkanari-pkgs/kkanari-vite-0.1.0.tgz
npm install    /tmp/kkanari-pkgs/kkanari-runtime-0.1.0.tgz   # optional: read the release ID in your app

npx kkanari --help
```

### 2. Generate the config and the infrastructure template

```bash
npx kkanari init --app my-shop --bucket my-shop-releases-<account-id> --with-distribution
```

| Option | Meaning |
|---|---|
| `--app` | App name. Used as a prefix for resource names |
| `--bucket` | Name of the new S3 bucket. **Must be globally unique**; appending your account ID avoids clashes. Defaults to `<app>-releases` |
| `--with-distribution` | Also create a new CloudFront distribution (use this for a new project) |
| `--region` | Bucket region. Defaults to `AWS_REGION` or `ap-northeast-2` |
| `--github org/repo` | Also create deploy/control IAM roles for GitHub Actions. Your account must already have the GitHub OIDC provider |
| `--metrics` | Error tracker for automatic rollback: `sentry`, `datadog-rum`, `cloudwatch`, `http`, `none`. Asked interactively if omitted |

`init` **asks which error tracker you use.** If it finds Sentry, Datadog or CloudWatch RUM in `package.json`, that one is the default. It fills in the config's `guard` for the chosen tool and shows the line to add to your app and the secrets to set. When it cannot ask (for example in CI), it uses the detected tool, or "none" if there is nothing to detect.

**"None" is fine.** Ratio changes, previews, promote and rollback all still work. Because nothing watches the error rate, the config makes every increase wait for a person to check and run `kkanari approve`.

Generated files:

| File | Contents |
|---|---|
| `kkanari.config.ts` | Config file. The KVS ARN and distribution ID are still `REPLACE_ME`; step 4 fills them in |
| `kkanari-stack.json` | CloudFormation template: bucket, KeyValueStore, two edge functions, CloudFront distribution |
| `.github/workflows/kkanari-*.yml` | Workflows for deploy, manual control (buttons) and automatic progression (every 5 min) |

### 3. Create the infrastructure (about 4 minutes)

```bash
aws cloudformation deploy --template-file kkanari-stack.json \
  --stack-name my-shop-canary --capabilities CAPABILITY_NAMED_IAM --region ap-northeast-2
```

### 4. Write the created resources into the config

```bash
npx kkanari link --stack my-shop-canary
```

This reads the KVS ARN and distribution ID from the stack outputs and writes them into `kkanari.config.ts`.

### 5. Add the build plugin

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { canary } from '@kkanari/vite'

export default defineConfig({
  plugins: [react(), canary()],
})
```

The plugin makes the built JS and CSS URLs point at this release's folder (`/releases/<id>/…`). The URL in the browser's address bar stays the same, so your router config does not change. If you forget the plugin, `deploy` stops before uploading anything.

Not using Vite? Set your build tool's asset base path (for example webpack `publicPath`) to the `KKANARI_BASE` environment variable. For Next.js, see [below](#nextjs).

### 6. First deploy (about 5 s; live on the site in about 10 s)

```bash
npx kkanari deploy
```

You don't need to commit first. The first release becomes **stable right away**, because there is no earlier release to compare it with. Your site's address is the stack output `DistributionDomainName`:

```bash
aws cloudformation describe-stacks --stack-name my-shop-canary --region ap-northeast-2 \
  --query "Stacks[0].Outputs[?OutputKey=='DistributionDomainName'].OutputValue" --output text
# → dxxxxxxxxxxxx.cloudfront.net
```

### 7. Second deploy: a canary

Change something and deploy again. This time the new release goes to **only 5% of visitors**.

```bash
npx kkanari deploy
npx kkanari status
```

```
stable   7adc3a8
canary   dea9baa   5%   step 1/3
next     25%
```

From here you can:

| Goal | How |
|---|---|
| See the new release in your own browser | `https://<domain>/?__canary=canary` (`=stable` for stable, `=off` to undo, `=<id>` for a specific release) |
| Change the ratio | `npx kkanari set 50` |
| Ship to the office (IP ranges, headers…) first | add `segments` and a `{ segments: ['internal'], pause: '1d' }` step ([targeted rollout](docs/operations.md#대상-지정-배포-링-배포), Korean) |
| Ship it to everyone | `npx kkanari promote` |
| Stop the canary | `npx kkanari rollback` |
| Undo a promote | `npx kkanari revert` |
| List stored releases | `npx kkanari list` |
| Measure the real ratio and check the setup | `npx kkanari doctor --live https://<domain>/` |

A ratio change starts reaching visitors in about 15 seconds and reaches all of them in about a minute.

To see and drive the rollout on a screen instead, run `npx kkanari ui` and open the address it prints. It only listens on 127.0.0.1 and needs the one-time token in that address.

For QA and product people on the live site, turn on the in-app panel: pass `canary({ panel: true })` to the build plugin and open the site with `?__kkanari_debug=1`. It shows which release this page is and lets you pin **your own browser** to canary or stable. Regular visitors never see it and only download an ~800-byte loader. Ratio, approval and rollback stay in `kkanari ui`. The panel needs the latest edge functions (re-apply Terraform or run `kkanari attach`).

> **Steps (5% → 25% → 100%) do not advance by themselves.** Something has to run `kkanari tick` regularly. There are two ways:
> - Deploy and keep watching: `npx kkanari deploy --watch` (checks every minute and stops at an approval step)
> - The generated GitHub Actions workflow `kkanari-tick.yml` (every 5 minutes)
>
> Without either of these, move forward yourself with `set` and `promote`. Edit `rollout.steps` in the config to change the steps and wait times.

### 8. Turn on automatic rollback (optional)

If you picked a tool in step 2, `guard` is already filled in; just add the line that passes the release ID. To turn it on later, name the tool in the config's `guard`.

| Tool | In your app | `guard.provider.type` |
|---|---|---|
| CloudWatch metrics | Emit session and error metrics with a `Release` dimension | `cloudwatch` |
| Sentry | `Sentry.init({ dsn, release })` | `sentry` |
| Datadog RUM | `datadogRum.init({ …, version: release })` | `datadog-rum` |
| Anything else (New Relic, in-house logs, …) | Expose an endpoint or module that returns per-release counts | `http`, `custom` |

```ts
import { release } from '@kkanari/runtime'   // this build's release ID
```

If the canary's error rate is clearly higher than stable's, `tick` and `watch` roll it back automatically. "Clearly" means statistically significant, so a few unlucky sessions do not trigger a rollback. Progression and rollback were verified end to end on real AWS with CloudWatch. Sentry and Datadog have not been tested against real accounts yet.

Per-tool configuration and caveats (Korean): [docs/metrics.md](docs/metrics.md)

### 9. Move to GitHub Actions (optional)

1. Run `init` again with `--github org/repo` to get a template that includes the IAM roles, then update the stack. Your account needs the GitHub OIDC provider (`token.actions.githubusercontent.com`).
2. Put the stack outputs `DeployRoleArn` and `ControlRoleArn` into the repository variables `KKANARI_DEPLOY_ROLE` and `KKANARI_CONTROL_ROLE`.
3. The manual-control workflow uses the `production` environment. Add required reviewers to that environment to limit who can approve, promote and roll back.

The workflows have not been run on real GitHub yet.

### 10. Clean up

```bash
aws cloudformation delete-stack --stack-name my-shop-canary --region ap-northeast-2
```

The bucket is **kept** when the stack is deleted, so you cannot lose it by accident. Versioning is also enabled. Empty the bucket in the S3 console (including all versions), then delete it.

### Next.js

Only static export is supported.

```js
// next.config.js
const { withCanary } = require('@kkanari/next')
module.exports = withCanary({ output: 'export' })
```

When `init` finds `next` in `package.json`, it sets `routing` to `{ mode: 'static' }` and `build.outDir` to `out`. The Next.js integration has unit tests only and has not been deployed yet.

## Security

**kkanari has no server, no account and no central service.** It runs on your machine or in your CI, talks only to your AWS account, and writes only to your S3 bucket and your KeyValueStore. No data is sent to kkanari.

- **It never takes or stores credentials.** It reads them the same way the AWS CLI does (the AWS SDK default chain). It never writes them to files, prints them, or sends them anywhere but AWS. It cannot do anything your credentials could not already do.
- **Secrets cannot go in the config file.** Fields like `token` or `secret` fail validation. You write the name of an environment variable instead.
- **Outbound requests are limited.** They go to your AWS account, to Sentry, Slack or a webhook only if you enable them, and to your own site when you run `doctor --live`. There is no telemetry.
- **Permissions are narrow.** Broad permissions are needed only once, to create the infrastructure. After that, the deploy role only uploads releases and updates the KVS value. The control role used for approve and rollback cannot write release folders at all. GitHub Actions uses short-lived OIDC credentials, so no access keys go into the repository.
- **Internal files never reach visitors.** The rollout state and the deploy records are blocked twice, by the edge function and by the bucket policy. We confirmed the bucket policy still blocks them while the function was detached. Opening old releases by URL and path traversal are blocked too.
- **Visitor cookies do not contain IP addresses.** The value is a hash mixed with a per-installation secret, and the cookie is `HttpOnly`.

Caveats: the `kkanari-stack.json` generated by `init` and your Terraform state contain the edge function's secret. Do not publish them. kkanari has not had an external security audit.

Details (Korean): [docs/security.md](docs/security.md)

## Packages

| Package | Contents |
|---|---|
| `@kkanari/cli` | the `kkanari` command and `defineConfig` |
| `@kkanari/edge` | edge routing logic (pure functions) and the CloudFront Function sources |
| `@kkanari/vite` | Vite plugin |
| `@kkanari/next` | `next.config` helper (static export only) |
| `@kkanari/runtime` | release ID and channel for your app, plus the in-app panel (`/panel`). Zero dependencies |
| `infra/terraform` | Terraform module: KeyValueStore, two functions, IAM |

## Documentation

The documentation is currently written in Korean.

| Document | Contents |
|---|---|
| [docs/design.md](docs/design.md) | current design: request handling, data, commands, automatic rollout, code layout |
| [docs/design-changes.md](docs/design-changes.md) | what changed from the original design and why |
| [docs/adoption.md](docs/adoption.md) | attaching to a running production environment |
| [docs/operations.md](docs/operations.md) | commands by situation, IAM, automatic rollback, incidents |
| [docs/poc-checklist.md](docs/poc-checklist.md) | real-AWS test results and what is still unverified |
| [docs/metrics.md](docs/metrics.md) | metrics for automatic rollback: CloudWatch, Sentry, Datadog, HTTP, custom |
| [docs/security.md](docs/security.md) | credentials, outbound requests, stored data, permissions, visitor-side security |
| [docs/roadmap.md](docs/roadmap.md) | what comes next |
| [infra/terraform/README.md](infra/terraform/README.md) | Terraform module |

## Development

```bash
pnpm install
pnpm test          # builds everything, then runs the tests
pnpm typecheck
node packages/cli/dist/bin.js --help
```

- Requires Node 20+ and pnpm.
- `packages/edge/src/route.ts` is compiled and shipped **as-is** inside the CloudFront Function. It uses conservative syntax (no destructuring, spread, optional chaining, `for…of`, classes, or `await` inside call arguments). Tests check the built output for these.
- Building `@kkanari/edge` also regenerates `infra/terraform/functions/`. Commit both together.

## License

[MIT](LICENSE)
