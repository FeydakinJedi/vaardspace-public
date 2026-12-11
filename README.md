# vaardspace-public (template)

Public TTRPG wiki: Astro Starlight + Sveltia CMS, deployed to Cloudflare Workers (static assets).
Holds everything players and GMs may see. **Never commit GM secrets here**; they belong in the private `vaardspace-gm` repo.

## Layout
| Path | Purpose |
|---|---|
| `src/content/docs/` | Wiki pages (Markdown, each with a `title`). Players and GMs edit these. |
| `public/img/` | Non-map images. |
| `public/maps/` | Map images (webp). |
| `public/admin/` | Sveltia CMS (`index.html`, `config.yml`). |
| `scripts/obsidian-to-starlight.mjs` | Converts an Obsidian vault to Starlight content. |
| `.github/CODEOWNERS` | Everything needs GM review except content paths. |
| `.github/workflows/checks.yml` | Builds every PR. |
| `wrangler.jsonc` | Cloudflare Workers static-assets deploy config. |

## Develop
```
npm install
npm run dev        # http://localhost:4321
npm run build
```
Requires Node >= 22.23.4 (see `.nvmrc`).

## Convert an Obsidian vault
```
node scripts/obsidian-to-starlight.mjs --src ../my-vault --out . --dry-run   # preview + report
node scripts/obsidian-to-starlight.mjs --src ../my-vault --out .
```
Read `conversion-report.md` before committing. Move any GM-only text (including `%% comments %%`) to the GM repo first.

## Template checklist (replace for each new wiki)
1. `astro.config.mjs`: `title`, and `site` (custom domain).
2. `wrangler.jsonc`: `name`.
3. `public/admin/config.yml`: `repo`, `base_url` (your sveltia-cms-auth Worker), `site_url`.
4. `.github/CODEOWNERS`: owner token (`@user` or `@org/team`).
5. `public/admin/index.html`: pinned Sveltia CMS version.

## Cloudflare (Workers Builds)
Connect this repo. Build command `npm run build`, deploy command `npx wrangler deploy`, set `NODE_VERSION` to 22 or newer. Set **no secrets** on this project. Attach your custom domain.

## Branch protection (GitHub, repo settings)
Require a PR, require review from code owners, block force-pushes. **With a single GM, requiring code-owner review blocks self-merges**: allow admins/specified actors to bypass, or have two GMs.

## Not built yet
Themes (live toggle), maps (Leaflet) and the map editor, the OAuth Worker for Sveltia. See the implementation plan.
