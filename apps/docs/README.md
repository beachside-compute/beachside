# Beachside documentation site

This workspace builds the development documentation at the canonical origin `https://beachside.run`. It is static Astro 7 with Starlight 0.42 and Pagefind. The landing page is `/`; curated docs are under `/docs/`.

## Work locally

From the repository root, install Bun 1.4.4 and run:

```sh
bun install --frozen-lockfile
bun run docs:check
bun run --cwd apps/docs dev
```

`docs:check` builds public workspace packages, checks Astro content and TypeScript examples, validates Markdown routes and anchors, checks generated TypeScript and provider evidence, builds the static site and Pagefind index, checks output, and runs SDK quickstart flows against temporary fake provider processes. The fake is a simulation only.

The credential broker example and generated API index use the external client revision pinned in this workspace. The docs check builds that client with Beachside's TypeScript compiler. To update the pin, change the commit in `package.json`, refresh the root lockfile, and regenerate the TypeScript API index.

## Cloudflare static assets

`wrangler.jsonc` points at `./dist` and configures `404-page` fallback. The site is static assets only, with no Worker script. The 1.0 beta waitlist and its signup endpoint live in the `beachside-landing` repository at https://beachsidecompute.com/beta/; the docs `/beta/` page links there.

To inspect routing locally after a build, use a Wrangler 4 installation and run `wrangler dev --config apps/docs/wrangler.jsonc` from the repository root (or run it in `apps/docs` with `--config wrangler.jsonc`). Unknown paths should return HTTP 404 with the generated `404.html`.

The Worker keeps its original name, `sandbar-docs`. It serves `beachside.run` and `www.beachside.run`, both bound as custom domains in `wrangler.jsonc`, so a deploy keeps them attached. Every listed domain's zone must be on the deploy account. Pages canonicalize to `https://beachside.run/`.

`.github/workflows/docs-deploy.yml` deploys on pushes to `main` that change `apps/docs/**`, `bun.lock` or the workflow itself, and can be run manually. It reruns `bun run docs:check` before `wrangler deploy`. It reads `CLOUDFLARE_ACCOUNT_ID` (the Cloudflare account that owns the `beachside.run` zone) and `CLOUDFLARE_API_TOKEN` (Workers Scripts edit, Workers Routes edit and Zone read on that account) from the protected `production` GitHub environment. Pull request checks only build and test; they receive no deployment credentials. Preview deployments, if introduced, should use `noindex` and must not publish an unmerged stack to the canonical domain. The canonical site is public: `robots.txt` allows all crawlers and lists the sitemap, and the dist check rejects `noindex` on any page.

## Content structure

Brand images are served from `public/brand/` at `https://beachside.run/brand/`.
`beachside/mark.png` is the transparent product sunset for email and other small
placements; `mark.svg` is its vector source, extracted from the product social
preview to match `src/components/Logo.astro`. The product social preview and the
`beachside-compute/` company logos are copied from the repository's `brand/`
directory. Keep these public URLs stable: sent emails may reference them long
after a deployment. Use PNG for email and SVG for vector uses.

The public docs focus on the SDK: getting started, agent prompts, everyday guides,
provider setup and tested support, adapter authoring, and TypeScript reference.
The homepage and `/alternate` share `src/components/landing/Landing.astro`. The alternate uses an animated terminal hero. The previous homepage remains at `/alternate-2`. All three routes are static and canonicalize to `/`. Share the URLs directly for comparisons.

Docs pages link to their Markdown source under **Other formats** on desktop or
in the footer when the desktop table of contents is hidden. The page metadata
advertises the same `.md` URL and the `/llms.txt` index. MDX pages expose their
source, including component markup.

The getting started page imports `examples/getting-started-*.ts`
as its displayed code, so the copyable examples are checked by the examples
TypeScript project. Synchronized provider tabs switch install commands, credentials, code, and run commands together. The examples are not executed in offline checks because they
create real sandboxes. Getting started installs from npm; the Modal tab runs from a checkout because Modal is unpublished.

The Recipes section at `/docs/recipes/` has one page per application in the root
`examples/` directory (PR review, Pi tracing, OpenCode), each linking to its source.
When an example's README changes, keep its recipe page in step.
These applications are distinct from the docs fixtures in `apps/docs/examples/`;
their recorded live acceptance does not run during the docs build.

Provider test evidence comes from the reviewed JSON files in
`packages/sdk-qualification/provider-qualification/results/`. After an authorized
run, update the provider's existing file and run the qualification renderer.
Keep `providers/support.md` consistent with those operation-level results. The
normal docs build checks drift and never calls live providers.
