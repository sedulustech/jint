/**
 * The docs that ship with jint: the repo's docs/ pages, embedded in the package (and in the
 * compiled binary) as text, so an agent with only the CLI reads the same pages the site shows. A
 * guard test fails when a page is neither embedded here nor left out on purpose.
 */

import docByog from "../../../docs/byog.md" with { type: "text" };
import docCalibration from "../../../docs/calibration.md" with { type: "text" };
import docCaptures from "../../../docs/captures.md" with { type: "text" };
import docConfidence from "../../../docs/confidence.md" with { type: "text" };
import docConfig from "../../../docs/config.md" with { type: "text" };
import docDirectives from "../../../docs/directives.md" with { type: "text" };
import docEndpoints from "../../../docs/endpoints.md" with { type: "text" };
import docGrammars from "../../../docs/grammars.md" with { type: "text" };
import docGuidesComposingRules from "../../../docs/guides/composing-rules.md" with { type: "text" };
import docGuidesWritingRules from "../../../docs/guides/writing-rules.md" with { type: "text" };
import docHowToUse from "../../../docs/how-to-use.md" with { type: "text" };
import docInstall from "../../../docs/install.mdx" with { type: "text" };
import docLocal from "../../../docs/local.md" with { type: "text" };
import docReferenceCli from "../../../docs/reference/cli.md" with { type: "text" };
import docReferenceConfig from "../../../docs/reference/config.md" with { type: "text" };
import docReferenceEnvironment from "../../../docs/reference/environment.md" with { type: "text" };
import docTargets from "../../../docs/targets.md" with { type: "text" };
import docUseCasesBashRemoveStaleComments from "../../../docs/use-cases/bash/remove-stale-comments.md" with { type: "text" };
import docUseCasesCssUsePaletteColors from "../../../docs/use-cases/css/use-palette-colors.md" with { type: "text" };
import docUseCasesDocsKeepUseCasesShort from "../../../docs/use-cases/docs/keep-use-cases-short.md" with { type: "text" };
import docUseCasesReactAlwaysNameEffects from "../../../docs/use-cases/react/always-name-effects.md" with { type: "text" };
import docUseCasesSecurityKeepSecretsOutOfConfig from "../../../docs/use-cases/security/keep-secrets-out-of-config.md" with { type: "text" };
import docUseCasesSeoNameThePageForSearchResults from "../../../docs/use-cases/seo/name-the-page-for-search-results.md" with { type: "text" };
import docUseCasesSkillsKeepASkillComplete from "../../../docs/use-cases/skills/keep-a-skill-complete.md" with { type: "text" };
import docUseCasesSlopSpotLlmWrittenProse from "../../../docs/use-cases/slop/spot-llm-written-prose.md" with { type: "text" };
import docUseCasesTestsKeepSubjectTestsInProcess from "../../../docs/use-cases/tests/keep-unit-tests-in-process.md" with { type: "text" };
import docUseCasesTypescriptEnforcingStdlibUse from "../../../docs/use-cases/typescript/enforcing-stdlib-use.md" with { type: "text" };
import docUseCasesTypescriptRewriteStatefulComments from "../../../docs/use-cases/typescript/rewrite-stateful-comments.md" with { type: "text" };
import docUseCasesXFlagGeneratedReplies from "../../../docs/use-cases/x/flag-generated-replies.md" with { type: "text" };
import docWhatAreRules from "../../../docs/what-are-rules.md" with { type: "text" };
import docWhatIsJint from "../../../docs/what-is-jint.md" with { type: "text" };

/** Each embedded doc: its name (the path under docs/, without .md) and its markdown. */
export const DOC_FILES: Readonly<Record<string, string>> = {
  byog: docByog,
  calibration: docCalibration,
  captures: docCaptures,
  confidence: docConfidence,
  config: docConfig,
  directives: docDirectives,
  endpoints: docEndpoints,
  grammars: docGrammars,
  "how-to-use": docHowToUse,
  install: docInstall,
  local: docLocal,
  targets: docTargets,
  "what-are-rules": docWhatAreRules,
  "what-is-jint": docWhatIsJint,
  "reference/cli": docReferenceCli,
  "reference/config": docReferenceConfig,
  "reference/environment": docReferenceEnvironment,
  "guides/composing-rules": docGuidesComposingRules,
  "guides/writing-rules": docGuidesWritingRules,
  "use-cases/bash/remove-stale-comments": docUseCasesBashRemoveStaleComments,
  "use-cases/css/use-palette-colors": docUseCasesCssUsePaletteColors,
  "use-cases/docs/keep-use-cases-short": docUseCasesDocsKeepUseCasesShort,
  "use-cases/react/always-name-effects": docUseCasesReactAlwaysNameEffects,
  "use-cases/security/keep-secrets-out-of-config": docUseCasesSecurityKeepSecretsOutOfConfig,
  "use-cases/seo/name-the-page-for-search-results": docUseCasesSeoNameThePageForSearchResults,
  "use-cases/skills/keep-a-skill-complete": docUseCasesSkillsKeepASkillComplete,
  "use-cases/slop/spot-llm-written-prose": docUseCasesSlopSpotLlmWrittenProse,
  "use-cases/tests/keep-unit-tests-in-process": docUseCasesTestsKeepSubjectTestsInProcess,
  "use-cases/typescript/enforcing-stdlib-use": docUseCasesTypescriptEnforcingStdlibUse,
  "use-cases/typescript/rewrite-stateful-comments": docUseCasesTypescriptRewriteStatefulComments,
  "use-cases/x/flag-generated-replies": docUseCasesXFlagGeneratedReplies,
};

/** The front matter of a doc is the site's; the body is what a reader wants. */
function bodyOf(markdown: string): string {
  return markdown.replace(/^---\n[\s\S]*?\n---\n+/, "");
}

function fieldOf(markdown: string, field: string): string {
  const match = markdown.match(new RegExp(`^${field}: "?(.*?)"?$`, "m"));
  return match?.[1] ?? "";
}

/** Every embedded doc with its one-line description, in name order. */
export function listDocs(): { name: string; description: string }[] {
  return Object.entries(DOC_FILES).map(([name, markdown]) => ({
    name,
    description: fieldOf(markdown, "description"),
  }));
}

export function readDoc(name: string): string | null {
  const markdown = DOC_FILES[name.replace(/\.md$/, "")];
  return markdown === undefined ? null : bodyOf(markdown);
}
