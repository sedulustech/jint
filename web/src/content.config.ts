import { glob } from "astro/loaders";
import { z } from "astro/zod";
import { defineCollection } from "astro:content";

// The docs are the repo's own docs/ pages: one source, read here and on GitHub. Front matter is
// the contract - the site derives nothing from the body - so a doc missing a field fails the build.
const docs = defineCollection({
  loader: glob({
    pattern: [
      "*.md",
      "*.mdx",
      "guides/*.md",
      "guides/*.mdx",
      "use-cases/**/*.md",
      "use-cases/**/*.mdx",
      "reference/*.md",
      "reference/*.mdx",
    ],
    base: "../docs",
  }),
  schema: z.object({
    title: z.string().min(1),
    description: z.string().min(1).max(200),
    sidebar: z
      .object({
        label: z.string().min(1).optional(),
      })
      .strict()
      .default({}),
  }),
});

export const collections = { docs };
