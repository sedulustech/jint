/**
 * Node runtime rules: does the code re-write a facility the node platform ships. The rule names
 * node modules, so it belongs to this domain rather than to a language domain.
 */

export { should_use_stdlib } from "./should-use-stdlib.ts";

import { should_use_stdlib } from "./should-use-stdlib.ts";

export const rules = [should_use_stdlib];
