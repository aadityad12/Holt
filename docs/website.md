# Holt website

The [landing page](index.html) is static. Open it in a browser from a checkout. The page uses relative asset URLs, so it also works under a project path such as `/Holt/`. Docs and source links point to the public `main` branch on GitHub.

The website includes only the landing page, [brand assets](brand/holt-current.svg), the demo [tour](screenshots/tour.gif), the light screenshots of Picks, Applier and Usage, and public files in `docs/site/`. Keep private data out of those directories. The [Manrope license](site/Manrope-LICENSE.txt) ships with the font.

The [sharing image](site/holt.png) is a 1200 × 630 PNG. If the site moves, change the canonical URL and the absolute Open Graph and Twitter image URLs in the landing page, then update the website links in the repository and its README. GitHub uses a separate image upload in **Settings → General → Social preview** for links to the repository.

## Verify a change

From the repository root with Node.js 22.12+ (22.x) and pnpm installed, run:

```sh
pnpm install --frozen-lockfile
pnpm --filter @holt/demo exec playwright install chromium
pnpm --filter @holt/demo exec playwright test site.spec.ts
```

Use the [local demo](demo.md) for screenshots. The desktop view is the chat **Keep hot tiles in the cache** at 1120 × 760. The phone view shows **Changes** in that chat at 390 × 844. Use light mode for both.

## Publish from GitHub

1. Merge the website, docs and [publishing workflow](../.github/workflows/pages.yml) into `main` after checks pass.
2. In **Settings → Pages**, choose **GitHub Actions** as the publishing source.
3. In **Actions → Publish Holt website**, run the workflow on `main`. Other branches skip deployment. Pushing a commit alone leaves the live site unchanged.
4. Open the deployment URL. Verify the demo, command copy, screenshots and documentation links on a phone and a desktop.
5. Once the site is live, add that URL to the repository's **About** field and README. Check **Settings → Code security** for private vulnerability reporting and verify that visitors have a private reporting option.

To roll back, revert the website changes on `main` and run the workflow again. This deployment does not install or update a Holt host.
