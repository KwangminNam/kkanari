# kkanari

**English** · [한국어](README.ko.md)

> ⚠️ **Work in progress.** kkanari is not released yet and is **not published to npm**. APIs, package names and config fields may still change. Do not use it in production yet.

Canary deployments for static frontends on AWS. Ship a new build to 5% of visitors, watch the error rate, then roll forward or back — in seconds, without rebuilding and without cache invalidation.

kkanari uses only S3, CloudFront, CloudFront Functions and CloudFront KeyValueStore. There are no servers or containers to run.

```bash
kkanari deploy            # build → upload → serve to 5% first
kkanari set 25            # change the ratio. Live in ~15s, no rebuild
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

- deploy, ratio changes, promote, rollback and revert reach visitors in about 12–15 seconds
- a 50% canary measured 47.3% over 400 simulated visitors; the cache did not split per visitor
- automatic progression 10% → 30% → stable with no human step
- automatic rollback of a release with a 5% error rate, on the first check
- **zero Terraform drift** after more than ten deploys, rollbacks and promotes
- the CloudFormation quick-start template deploys and serves traffic

Testing on real AWS found five bugs that the local test suite missed. All five are fixed. One of them, an `await` placement that CloudFront's JavaScript runtime rejects, made every request return 503. Details: [docs/poc-checklist.md](docs/poc-checklist.md).

**Not verified yet**: the Sentry metric provider, the GitHub Actions workflows, real browsers (back/forward cache, mobile Safari), frameworks other than plain Vite and Next.js static export.

292 local tests pass.

## Quick start (new project)

> kkanari is not on npm yet. To try it, clone this repository and run the CLI from source (see [Development](#development)).

```bash
# 1. Generate a config file, GitHub Actions workflows and a CloudFormation template
kkanari init --app shop --with-distribution --github my-org/shop

# 2. Create the infrastructure
aws cloudformation deploy --template-file kkanari-stack.json \
  --stack-name shop-canary --capabilities CAPABILITY_NAMED_IAM

# 3. Fill the created resource IDs into the config file
kkanari link --stack shop-canary
```

Add the build plugin to your app:

```ts
// vite.config.ts
import { canary } from '@kkanari/vite'
export default defineConfig({ plugins: [react(), canary()] })
```

```ts
// pass the release ID to your error tracker (needed for automatic rollback)
import { release } from '@kkanari/runtime'
Sentry.init({ dsn: '…', release })
```

Next.js (static export only):

```js
// next.config.js
const { withCanary } = require('@kkanari/next')
module.exports = withCanary({ output: 'export' })
```

Deploy. The first release becomes stable right away because there is nothing to compare it with.

```bash
kkanari deploy
kkanari status
```

Already running S3 + CloudFront in production? Follow [docs/adoption.md](docs/adoption.md) to attach kkanari without downtime.

## Packages

| Package | Contents |
|---|---|
| `@kkanari/cli` | the `kkanari` command and `defineConfig` |
| `@kkanari/edge` | edge routing logic (pure functions) and the CloudFront Function sources |
| `@kkanari/vite` | Vite plugin |
| `@kkanari/next` | `next.config` helper (static export only) |
| `@kkanari/runtime` | release ID for your app. Zero dependencies |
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

Not decided yet.
