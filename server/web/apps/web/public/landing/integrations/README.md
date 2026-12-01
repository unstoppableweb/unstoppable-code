# Integration identities

Downloaded from the owners' official resources on October 1–2, 2026. These files
are unmodified. GCP is the source of truth for this static artwork; the website
references content-hashed public URLs in `src/content/marketing-assets.ts`.
The original files are no longer duplicated in `public/`.

Uploaded through the in-app browser to the existing production
`gs://unstoppable-client-assets/images/homepage/` folder on October 2, 2026.
All six anonymous public downloads returned HTTP 200 with the expected image
content type and matched the source bytes exactly. No bucket permissions or
existing objects were changed.

| Original file                           | GCP object name (under `images/homepage/`) |
| --------------------------------------- | ------------------------------------------ |
| `google-drive.svg`                      | `google-drive-00aad4f42983.svg`            |
| `gmail.svg`                             | `gmail-0d0ecbd4adbb.svg`                   |
| `linear-logo.svg`                       | `linear-logo-e683e95a5eb9.svg`             |
| `made-for-notion.svg`                   | `made-for-notion-27f10ff3abb9.svg`         |
| `jira-attribution.svg`                  | `jira-attribution-47bce60824ac.svg`        |
| `../home/mobile-merge-128a4c61b0e0.png` | `mobile-merge-128a4c61b0e0.png`            |

The suffixes are the first 12 characters of each source's SHA-256. Publish changed
artwork as a new content-hashed object, then update the shared URL map. Never
overwrite these objects: doing so would invalidate their cache identity.
The SVG branding sources and usage conditions follow.

- `google-drive.svg` and `gmail.svg`: unmodified 36px vector assets from
  Google's official asset host, replacing the raster icons in the integration row.
  [Google's compatibility guidance](https://partnermarketinghub.withgoogle.com/brands/google/use-cases/product-co-branding/)
  permits accurate compatible-product grids without implying endorsement and
  requires trademark attribution. Original icon URLs:
  - https://kstatic.googleusercontent.com/files/d57b24106c34c7e50ef3d98423b94ddaf35ad2da73a9b9d4d12f52dbb9dd4c08c2957f6255ab8690d5ef0b32cff8287e09577d05e479d263e872160c4c9e8363
  - https://kstatic.googleusercontent.com/files/6d2a2dbaad1a3fe4c323dd6a4688db96e47b423de4175611399a97dc5b64a4ad7490d703aa0af80f28936e842e9d2448b1d74a530a2fe479a306d92281678efa
- `linear-logo.svg`: `logo-dark.svg` from the official
  [Linear brand asset archive](https://static.linear.app/design-assets/Linear-Brand-Assets.zip).
  [Linear's brand guidelines](https://linear.app/brand) permit the logomark in
  tight layouts and logo-only grids, require clear space and unaltered assets,
  and prohibit implied endorsement or affiliation. It remains fully visible
  on its own white tile. This is an interpretation of their published brand
  guidance, not blanket legal clearance or a partnership agreement.
- `made-for-notion.svg`: `Made for:with Notion badge/made-for-notion-white.svg`
  from the official `Made_forwith_Notion_badge.zip` linked in
  [Notion's brand usage guidelines](https://notion.notion.site/Notion-s-brand-usage-guidelines-How-to-use-Notion-s-brand-in-your-marketing-30a5510bc5644475a28844e427008bee).
  Notion explicitly allows integration badges and prohibits the standalone
  logo for app promotion. The original 132×60 badge is unchanged. It remains
  in composer prompt artwork; the homepage/code integration badge was replaced
  with Jira.
- `jira-attribution.svg`: unmodified `Jira_attribution_light.svg` from the
  [official Jira attribution archive](https://atlassian.design/assets/1f181c2c377d/logos/jira_attribution.zip),
  linked by [Atlassian's logo library](https://atlassian.design/foundations/logos).
  It retains the Jira mark, wordmark and Atlassian attribution in the source
  asset, displayed proportionally on a quiet light surface. **The local preview
  intentionally clips half the rightmost logo and fades it into the frame at
  the user's request. This reduces visible attribution and departs from
  Atlassian's clarity and clearance guidance; this cropped treatment is not
  cleared for publication.** The source SVG remains unchanged.
  [Atlassian's trademark policy](https://www.atlassian.com/legal/trademark)
  permits the general public to identify its products on websites without
  written consent when the marks are unmodified and not misleading. Applying
  that identification permission to a truthful integration row is an
  interpretation of the published policy, not a partnership agreement.
  The [official Rovo MCP server](https://www.atlassian.com/platform/rovo-mcp)
  supports Jira; the app includes Atlassian MCP curation and OAuth discovery
  coverage. No real Jira account was authenticated as part of this artwork edit.

The shared homepage/code section includes Google's and Jira's
trademark attribution. These integration references do not imply endorsement.
