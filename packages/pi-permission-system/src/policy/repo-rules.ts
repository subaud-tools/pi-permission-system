import type { ResolvedAccessIntent } from "#src/access-intent/access-intent";
import { cwdRelativePolicyValues } from "#src/access-intent/path-normalization";
import type {
  PolicyScope,
  ResolvedPolicyPaths,
} from "#src/config/policy-loader";
import {
  findRepoTops,
  isAbsent,
  type RepoTops,
  readRepoConfig,
  repoFileStamp,
} from "#src/config/repo-tops";
import type { PathFlavor } from "#src/path/path-flavor";
import type { PermissionCheckResult, PermissionState } from "#src/types";
import { mostRestrictiveOf } from "./restrictiveness";
import type { Ruleset } from "./rule";
import { composeScopes } from "./scope-composition";
import {
  composeRuleset,
  synthesizeBaseline,
  synthesizeDefaults,
} from "./synthesize";

/** The rules of one project config further up, which only restrict. */
export interface RepoRules {
  readonly path: string;
  /**
   * The ruleset of a session started beside the file, with `allow` wherever a
   * rule of another file decides: it answers `ask` or `deny` only by its own.
   */
  readonly rules: Ruleset;
}

/** The project configs further up than the session's directory. */
export class RepoRulesLoader {
  private readonly found: RepoTops;

  constructor(
    sessionCwd: string | null | undefined,
    private readonly flavor: PathFlavor,
  ) {
    this.found = findRepoTops(sessionCwd ?? "");
  }

  stamp(): string {
    return this.found.files.map((path) => `|${repoFileStamp(path)}`).join("");
  }

  resolvedPaths(): ResolvedPolicyPaths {
    return this.found.files.map((path) => ({
      name: "project",
      path,
      exists: !isAbsent(path),
      onlyRestricts: true,
    }));
  }

  /**
   * Load each file: its scope, for the fail-closed check, and its rules
   * composed with the home scopes among `scopes`, the session's own.
   */
  load(scopes: readonly PolicyScope[]): {
    scopes: PolicyScope[];
    rules: RepoRules[];
  } {
    const loaded = this.found.files.map((path) => {
      const { config, issues } = readRepoConfig(path);
      const scope: PolicyScope = {
        name: "project",
        config: { permission: config.permission, invalid: issues.length > 0 },
        floorsWhenInvalid: true,
      };
      return { path, scope };
    });
    return {
      scopes: loaded.map(({ scope }) => scope),
      rules: loaded
        .filter(({ scope }) => scope.config.permission)
        .map(({ path, scope }) => ({
          path,
          rules: restricting(scope, scopes),
        })),
    };
  }

  /** The stricter of `own` and what each file's rules answer for `intent`. */
  strictest(
    own: PermissionCheckResult,
    repoRules: readonly RepoRules[],
    intent: ResolvedAccessIntent,
    check: (
      rules: Ruleset,
      intent: ResolvedAccessIntent,
    ) => PermissionCheckResult,
  ): PermissionCheckResult {
    if (repoRules.length === 0) return own;
    const fromTops =
      intent.kind === "path-values"
        ? { ...intent, values: this.valuesFromTops(intent.values) }
        : intent;
    return mostRestrictiveOf([
      own,
      ...repoRules.map(({ rules }) => check(rules, fromTops)),
    ]);
  }

  /**
   * A path's match values with its spellings relative to the tops in place of
   * those relative to the session's directory. Without an absolute value (a
   * path whose base is unknown) they stay as they are.
   */
  private valuesFromTops(values: readonly string[]): readonly string[] {
    const absolute = values.filter((v) => this.flavor.impl.isAbsolute(v));
    if (absolute.length === 0) return values;
    const relative = absolute.flatMap((value) =>
      this.found.tops.flatMap((top) =>
        cwdRelativePolicyValues(value, top, this.flavor),
      ),
    );
    return [...new Set([...absolute, ...relative])];
  }
}

/** The strictest action `decide` gives for any of the rulesets. */
export function strictestAction(
  own: Ruleset,
  repoRules: readonly RepoRules[],
  decide: (rules: Ruleset) => PermissionState,
): PermissionState {
  const actions = [own, ...repoRules.map(({ rules }) => rules)].map(decide);
  if (actions.includes("deny")) return "deny";
  return actions.includes("ask") ? "ask" : "allow";
}

/** {@link RepoRules.rules} for `project`, between the home scopes. */
function restricting(
  project: PolicyScope,
  scopes: readonly PolicyScope[],
): Ruleset {
  const home = (name: string) => scopes.filter((scope) => scope.name === name);
  const { rules, writtenRules, universalFallback } = composeScopes([
    ...home("global"),
    project,
    ...home("agent"),
  ]);
  return composeRuleset(
    synthesizeDefaults(
      universalFallback?.action ?? "ask",
      universalFallback?.origin,
    ),
    synthesizeBaseline(writtenRules),
    rules,
  ).map((rule) =>
    rule.origin === "project" ? rule : { ...rule, action: "allow" },
  );
}
