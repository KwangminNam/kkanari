# kkanari

**English** · [한국어](README.ko.md)

> ⚠️ **Work in progress, and this branch (`next`) is mid-restructure.** kkanari is not released and is **not published to npm**. Commands, config fields and the stored format are still changing. Do not use it in production.
>
> CLI messages and most documentation are in Korean only.

Canary releases for the risky features of a static frontend on AWS (S3 + CloudFront).

**Your everyday deploys stay exactly as they are**: your own pipeline keeps writing to the bucket root. kkanari never writes there. When one feature is risky, you send that build to a few percent of visitors first, watch it, and either turn it off or ship it through your normal deploy.

```bash
kkanari canary --weight 5   # build → upload to /_kk/<id>/ → 5% of visitors get it
kkanari canary --plan slow  # start on one of the named schedules in your config (rollout.plans)
kkanari set 25              # change the ratio. No rebuild, no cache invalidation
kkanari rollback            # turn it off. Everyone is back on your normal deploy
kkanari finish              # after your normal deploy shipped the feature: end the canary
kkanari watch               # step up on a schedule, roll back if the error rate is bad
kkanari approve <id> --to <weight> / pause / resume
kkanari canary --preview    # upload only. Only people who open the link (?__canary=<id>) see it
kkanari segment on qa       # a target from your config (office IPs, a header, a cookie) gets the canary regardless of ratio
kkanari fix qa <release>    # pin a target to a release (unfix to undo)
kkanari ui                  # the same controls in a browser, on this machine only
kkanari status              # what visitors see right now
kkanari list                # uploaded releases and where each is in use
kkanari prune               # delete old unused releases (shows the plan and asks first)
kkanari history             # who did what, and when
kkanari doctor              # check config, KVS, bucket, distribution and site against each other
```

> **About the name.** *Kkanari* (까나리) is a small fish used to make *kkanari-aekjeot*, a Korean fish sauce you add a little at a time while tasting. That is what a canary release does. It also sounds like "canary".

## Why not just a feature flag?

If the change is a branch in your code (`if (flag)`), use a feature flag. It targets users more precisely and turns off without a deploy. kkanari is for **changes you cannot wrap in a flag**:

- Upgrading a library **your app uses** (React, a payment SDK, a design system). Two versions rarely fit in one bundle. This is about the site that consumes the library, not about shipping an SDK you publish to others (see [What works](#what-works))
- Changing the build tool or its settings (a new bundler, code splitting, polyfills)
- Wide refactors (replacing state management or the router)
- The deploy that removes a flag's branches

A flag splits one branch of the code. A canary splits the whole build, so you change no code and you also catch problems outside the branch.

## How it works

1. `kkanari canary` builds your app with its asset base set to `/_kk/<id>/` and uploads the result to that folder. Folders never change after upload.
2. A CloudFront Function looks at each **page** request. For the chosen visitors it rewrites the path to `/_kk/<id>/index.html`. Everyone else, and every file request (JS, CSS, images), goes to the bucket root with its path unchanged. While a canary is live, a response to a request without the `__cv` visitor cookie also sets that cookie, so a visitor stays on the same side when their IP changes; with no canary, nothing is added.
3. "Which canary, and how many percent" is one CloudFront KeyValueStore value. Changing the ratio and rolling back are edits to that value.

**When there is no canary, the function changes nothing**: no rewrite, no cookie, no headers. Responses are the same as before kkanari was attached.

Other properties:

- Visitors stay on one side (a cookie, with a deterministic fallback when cookies are blocked). Search bots always get your normal deploy.
- A tab that was open before the canary started keeps working, because file URLs are never rewritten.
- A canary has a time limit (30 minutes by default). The scheduler or `kkanari watch` keeps renewing it; a `set` renews it too. When nothing renews it, the edge turns the canary off by itself.
- `finish` refuses to run if the root `index.html` has not changed since the canary started, so a feature cannot silently disappear from visitors.
- If a command sees that the state changed while it was running, it does nothing and says so. `rollback` is the exception: it turns off whatever is live and tells you it was different.
- If the KeyValueStore value is missing, commands report "could not confirm" and exit 1 instead of reporting "no canary".

## What works

| | |
|---|---|
| Supported on this branch | Single-page apps (React, Vue, Svelte, plain TS) served from S3 through CloudFront, and fixed-URL files that other sites load (SDKs). Build tools: see "Build tools" below |
| Infrastructure | Your own S3 + CloudFront. The Terraform module in `infra/terraform` adds the KeyValueStore, two functions and IAM policies |
| Not supported | Server-rendered apps, Amplify Hosting, Vercel, HTML rendered by a backend, service workers that cache HTML, Lambda@Edge on viewer events, an existing CloudFront Function on viewer-request (it has to be merged by hand) |
| Bucket layout | `index.html` must be at the top of the bucket. A layout with `shop/index.html` inside a folder, or a CloudFront Origin Path, is not supported yet. `kkanari doctor` reports it |

### What a canary can split

kkanari splits **the HTML of your own site**: a chosen visitor gets the new `index.html`, and the new JS and CSS follow from it. The rule of thumb is whether visitors fetch the thing from your S3 + CloudFront on every visit.

| Case | Canary |
|---|---|
| Your SPA, including a new version of a package it bundles or a changed script URL in its `index.html` | Works |
| A file at a fixed URL that other sites load (`<script src="https://js.example.com/v1/sdk.js">`), or a thin npm loader that fetches such a file | `routing.mode: 'files'` (first version, on the `files` branch). See [docs/files.md](docs/files.md) |
| An npm package that contains all of its code | Cannot work. The code ships inside the consumer's bundle and never passes your CloudFront. The site that uses the package canaries its own build |
| Files on someone else's server | Cannot work. They do not pass your CloudFront |
| Server-rendered Next.js (SSR, ISR) | Not supported. The HTML comes from a server, so the server would need two versions too |
| A different ratio per micro-frontend on one screen | Not supported. The unit is one app |

### Build tools

kkanari judges the **build output**, not the tool that made it. One rule: use the `KKANARI_BASE` passed at build time as the prefix of file URLs. The table is what the automated tests confirm by building the same source in [examples/bundlers](examples/bundlers) with four tools (`packages/cli/test/bundlers.test.ts`).

| Tool | Pages (`spa`) | Single-file SDK (`files`) | SDK with code-split chunks (`files`) |
|---|---|---|---|
| Vite | Works, with the `@kkanari/vite` plugin | Works | Refused. Chunks are imported by relative path and would break for canary visitors only. Bundle into one file |
| webpack | Works. Set `output.publicPath` to `KKANARI_BASE` | Works | Works. Set `output.publicPath` to `KKANARI_BASE` (also checked on real AWS in Chrome) |
| Rollup | Works. Prefix the entry URL in your HTML with `KKANARI_BASE` | Works | Refused, same as Vite |
| esbuild | Works, same as Rollup | Works | Works. Set `publicPath` to `KKANARI_BASE` |

The in-app panel and release ID injection come only with `@kkanari/vite` and `@kkanari/next`. A build that cannot work is refused before upload, with the reason. The check looks for text in the output and cannot catch everything, so try the preview link first.

## Status

This branch has the smallest working loop of the new structure. Progress is tracked in [docs/restructure.md](docs/restructure.md).

**Measured on a real AWS account** (Seoul, 2026-12-22):

- with no canary, page and file responses carry no kkanari cookie or header and keep the origin's `Cache-Control`
- a 5% canary measured 5.05% over 4,000 simulated visitors; 50% measured 47.7% over 2,000. No visitor changed sides on a second request
- `rollback` reached every edge location we could see in about 51 seconds
- a canary with a 5-minute limit stopped being served within one second of its expiry time, with no command run
- `finish` was refused before the root deploy and accepted after it
- with the scheduler installed and no terminal open, a canary stepped from 5% to 25% and then waited for approval; with no canary the function made zero KVS API calls
- a schedule of 5% → 25% → 50% (approval) → 100% advanced by itself under `canary --watch`, stopped for approval, and a bad error rate rolled the canary back on the next check (exit code 5)
- with the KeyValueStore value corrupted, every visitor got the normal deploy; with it deleted, commands exited 1 without writing, and `terraform apply` restored it

**Not on this branch yet**: Slack and webhook alerts from the CLI, the CloudFormation quick start, GitHub Actions workflows, the setup commands (`init`, `attach`, `detach`). The `main` branch still has the previous structure, where every deploy went through kkanari.

Local tests: `pnpm test`.

## Try it

You need an S3 bucket served through CloudFront, with your app already deployed to the bucket root, plus Terraform, Node 20+ and pnpm.

**1. Infrastructure.** Add the module and attach the two functions to your default cache behavior.

```hcl
module "canary" {
  source      = "github.com/KwangminNam/kkanari//infra/terraform?ref=next"
  name        = "shop"
  app         = "shop"
  bucket_name = aws_s3_bucket.web.bucket
}

# in aws_cloudfront_distribution.default_cache_behavior
function_association {
  event_type   = "viewer-request"
  function_arn = module.canary.viewer_request_function_arn
}
function_association {
  event_type   = "viewer-response"
  function_arn = module.canary.viewer_response_function_arn
}
```

Your bucket policy has to let CloudFront read `_kk/*` and should deny `_kk/_canary/*` and `_kk/*/_release.json`. [poc/terraform/main.tf](poc/terraform/main.tf) is a complete example, including the SPA error response (403 → `/index.html`).

**2. Install from source** (not on npm yet). Build the packages, pack them, and install the packed files into your app.

```bash
git clone -b next https://github.com/KwangminNam/kkanari && cd kkanari
pnpm install && pnpm build
mkdir -p packed && for p in edge runtime cli vite; do (cd packages/$p && pnpm pack --pack-destination ../../packed); done

cd /path/to/your-app
npm install -D /path/to/kkanari/packed/kkanari-{edge,runtime,cli,vite}-0.1.0.tgz
npx kkanari --help        # the command is now available as `npx kkanari`
```

All four files go in one `npm install`, because `@kkanari/cli` and `@kkanari/vite` depend on the other two and none of them is on npm. With pnpm, point the two dependencies at the files in your app's `package.json` first, then `pnpm add -D` the `cli` and `vite` files and run `pnpm exec kkanari`:

```json
{ "pnpm": { "overrides": {
  "@kkanari/edge": "file:/path/to/kkanari/packed/kkanari-edge-0.1.0.tgz",
  "@kkanari/runtime": "file:/path/to/kkanari/packed/kkanari-runtime-0.1.0.tgz"
} } }
```

The commands below are written as `kkanari …`. Run them as `npx kkanari …` (or `pnpm exec kkanari …`) from your app folder.

**3. Config** in your app, `kkanari.config.ts`:

```ts
import { defineConfig } from '@kkanari/cli'

export default defineConfig({
  app: 'shop', // same as the module's `app`
  provider: {
    type: 'aws',
    region: 'ap-northeast-2',
    bucket: 'my-bucket',
    kvsArn: 'arn:aws:cloudfront::123456789012:key-value-store/…', // module output kvs_arn
    siteUrl: 'https://shop.example.com',
    distributionId: 'E1234567890ABC', // CloudFront distribution ID. doctor uses it to check function associations and cache settings
  },
  build: { command: 'pnpm build', outDir: 'dist' }, // your usual build command (npm run build, …)
})
```

If the Terraform module was given `segments` (targeting) or `files`, write **the same values** in the config file. When they differ, `kkanari doctor` reports that the function's options do not match the config. Ask whoever applied the module (your platform team) for the values.

**4. Build plugin** in `vite.config.ts`:

```ts
import { defineConfig } from 'vite'
import { canary } from '@kkanari/vite'

export default defineConfig({ plugins: [canary()] })
```

**5. Sign in to AWS, check, then run a canary.**

kkanari uses the AWS credentials already on your machine (`aws sso login`, or the profile named by `AWS_PROFILE`) and never asks for or stores a key. If you are not signed in, or your role lacks a permission, each command says which one and which Terraform output to attach. See "권한" in [docs/adoption.md](docs/adoption.md).

```bash
kkanari doctor                # nothing is changed. Fix what it reports first
kkanari canary --weight 5     # prints the next commands you can run
kkanari set 50
kkanari rollback              # or: deploy the feature your normal way, then `kkanari finish`
```

Changes reach all visitors in about a minute. To see the canary yourself, open `https://<site>/?__canary=canary`. `?__canary=stable` puts you back on your normal deploy.

## Running it without a terminal

`kkanari watch` only works while your terminal is open. The Terraform module can install a scheduler instead: EventBridge Scheduler invokes a Lambda function every minute, and that function runs the same `tick`.

```hcl
module "canary" {
  # …
  scheduler = {
    enabled  = true
    site_url = "https://shop.example.com"   # lets it skip the KVS API when there is no canary
    email    = "oncall@example.com"         # confirm the subscription email
    # metrics = { type = "sentry", org = "acme", project = "shop-web", environment = "production" }
    # secrets = { SENTRY_AUTH_TOKEN = "/shop/sentry-token" }   # SSM parameter names, never values
  }
}
```

- It emails you when it rolls back, pauses, steps up, needs an approval, or cannot read metrics.
- Two CloudWatch alarms watch the function from outside: it failed three times in five minutes, or it has not run for ten minutes. If the scheduler dies, the canary's lease runs out and the edge turns it off.
- A rollback is a normal run, not a failure. The function only fails when it cannot read the KVS or cannot write a rollback.
- The schedule and criteria come from the KeyValueStore (stored when the canary started). The function never reads your config file or anything from S3 to decide.
- The default lease is 30 minutes, so a canary cannot outlive a dead scheduler by more than half an hour. Without a scheduler or `watch`, a canary ends after 30 minutes; set `rollout.lease` to something longer, or `false`, if you run canaries by hand.

## Cost

The cost of kkanari is almost entirely **CloudFront KeyValueStore API calls**: $1 per 1,000 calls made from outside the function (confirmed on a real bill). Anything that polls that API adds up, so kkanari avoids polling it.

| Situation | KVS API calls | Roughly |
|---|---|---|
| No canary (scheduler or `tick`) | 0. It asks the edge function instead | $0 a month |
| A canary is live and being watched (the module's scheduler, or `watch`) | 2 at first, then a lease renewal every 10 minutes and one check an hour | $0.6 a day |
| A canary is live and `kkanari tick` is **started fresh each time** from cron | 2 per run. It does not remember the previous read | $2.9 a day at a 1-minute interval. Use the module's scheduler or `watch` |
| `provider.publicStatus: false`, or no `siteUrl` | 2 per check | $3.5 a day at a 1-minute interval |
| Commands you type | 2 to 6 | under a cent each |
| `kkanari ui` left open | 2 when it opens, then it reads through the edge. It stops reading when the tab is hidden or untouched for 10 minutes | about a cent an hour |

`kkanari watch` prints the expected daily cost when it starts and the number of calls it made when it ends.

Separately, attaching the functions adds CloudFront Functions and KeyValueStore read charges to **every request on that behavior, canary or not**: about $0.23 per million requests, after the monthly free tier of 2 million.

## Security

**kkanari has no server, no account and no central service.** It runs on your machine or in your CI, talks only to your AWS account, and writes only under its own folder in your S3 bucket and to your KeyValueStore. No data is sent to kkanari.

- **When running as a role, get credentials from a regional STS endpoint.** Temporary credentials from the global endpoint (`sts.amazonaws.com`) are rejected by KeyValueStore with `Authentication failed` (measured). Setting `AWS_REGION` is enough. In GitHub Actions, give `configure-aws-credentials` an `aws-region`.
- **It never takes or stores credentials.** It reads them the way the AWS CLI does (the AWS SDK default chain).
- **It cannot change your normal deploy.** The IAM policies from the module allow new objects only under the tool folder, no deletes, and read-only access to the root `index.html`.
- **Internal files never reach visitors.** History and ownership files are blocked by the edge function and by the bucket policy. Canary HTML cannot be opened by its folder URL.
- **Visitor cookies do not contain IP addresses.** The value is a hash mixed with a per-installation secret, and the cookie is `HttpOnly`.
- `/_kk/_canary/now` publicly returns the current canary ID, ratio and expiry (not the salt). Turn it off with `public_status = false` in the module and `provider.publicStatus: false` in the config.

Caveats: your Terraform state contains the edge function's secret. Do not publish it. kkanari has not had an external security audit.

## Packages

| Package | Contents |
|---|---|
| `@kkanari/cli` | the `kkanari` command and `defineConfig` |
| `@kkanari/edge` | edge routing logic (pure functions) and the CloudFront Function sources |
| `@kkanari/vite` | Vite plugin |
| `@kkanari/runtime` | release ID and channel for your app. Zero dependencies |
| `@kkanari/scheduler` | the Lambda entry point. Bundled into `infra/terraform/scheduler/index.mjs` |
| `infra/terraform` | Terraform module: KeyValueStore, two functions, IAM, optional scheduler |

## Documentation

The guides are in Korean for now.

| Document | What it covers |
|---|---|
| [docs/adoption.md](docs/adoption.md) | Attaching to a live site, permissions, detaching |
| [docs/operations.md](docs/operations.md) | A canary day step by step, schedules, targets, exit codes, when things go wrong |
| [docs/metrics.md](docs/metrics.md) | Automatic rollback criteria and connecting a metrics tool |
| [docs/design.md](docs/design.md) | How the edge function decides, the KVS value format, cost |
| [infra/terraform/README.md](infra/terraform/README.md) | Terraform module variables and outputs |
| [docs/restructure.md](docs/restructure.md) | What is built and what was measured on real AWS |

Documents for the previous structure are in `docs/archive/v2/`.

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
