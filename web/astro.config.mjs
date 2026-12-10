import { satteri } from "@astrojs/markdown-satteri";
import mdx from "@astrojs/mdx";
// @ts-check
import { defineConfig } from "astro/config";
import { CODE_HIGHLIGHT } from "./src/lib/consts.ts";
import { docLinksPlugin } from "./src/lib/doc-links.ts";
import { figuresPlugin } from "./src/lib/figures.ts";

export default defineConfig({
  // a page with a component in it is .mdx; a doc the CLI also ships stays .md
  integrations: [mdx()],
  // the canonical origin: previews and local builds also canonicalize to it, never to themselves
  site: "https://jint.sh",
  prefetch: { prefetchAll: true, defaultStrategy: "hover" },
  markdown: {
    processor: satteri({ mdastPlugins: [docLinksPlugin, figuresPlugin] }),
    shikiConfig: CODE_HIGHLIGHT,
  },
});
