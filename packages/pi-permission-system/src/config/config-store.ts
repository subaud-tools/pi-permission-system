import { existsSync } from "node:fs";
import { normalize } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { DebugReviewLogger } from "#src/logging/session-logger";
import {
  type DeclaredCommandEffects,
  detectShadowedCommandEffects,
  detectWrapperCommandEffects,
  NO_DECLARED_COMMAND_EFFECTS,
} from "./command-effects-config";
import { writeConfigValues } from "./config-file-writer";
import type { ConfigIssueSource } from "./config-issue-reporter";
import { loadAndMergeConfigs, loadUnifiedConfig } from "./config-loader";
import {
  getGlobalConfigPath,
  getLegacyExtensionConfigPath,
  getLegacyGlobalPolicyPath,
  getLegacyProjectPolicyPath,
  getProjectConfigPath,
} from "./config-paths";
import { buildResolvedConfigLogEntry } from "./config-reporter";
import {
  DEFAULT_EXTENSION_CONFIG,
  EXTENSION_ROOT,
  isRuntimeKnob,
  normalizePermissionSystemConfig,
  type PermissionSystemExtensionConfig,
  type RuntimeKnobValues,
} from "./extension-config";
import type { ResolvedPolicyPaths } from "./policy-loader";
import { readRepoConfig } from "./repo-tops";
import { syncPermissionSystemStatus } from "./status";

/** Read-only view of the current config — for consumers that only read. */
export interface ConfigReader {
  current(): PermissionSystemExtensionConfig;
}

/**
 * Narrow subset of `ConfigStore` that `PermissionSession` depends on.
 *
 * Using an interface rather than the concrete class avoids private-member
 * coupling between the class and test doubles.
 */
export interface SessionConfigStore extends ConfigReader {
  refresh(cwd: string | undefined, projectTrusted: boolean): void;
  logResolvedPaths(cwd?: string): void;
  /** The `commandEffects` declarations the last {@link refresh} loaded, scope stamped. */
  declaredCommandEffects(): DeclaredCommandEffects;
}

/**
 * Narrow subset of `ConfigStore` for the `/permission-system` command.
 *
 * Using an interface rather than the concrete class avoids private-member
 * coupling between the class and test doubles.
 */
export interface CommandConfigStore extends ConfigReader {
  /** Persist the given runtime knobs; `true` when the file was written. */
  save(
    knobs: Partial<RuntimeKnobValues>,
    ctx: ExtensionCommandContext,
  ): boolean;
  /** Reload, then name the project's file that decides `yoloMode`, if one does. */
  yoloModeFile(): string | undefined;
}

/** Narrow view of the manager's resolved policy paths (for `logResolvedPaths`). */
export interface ResolvedPolicyPathProvider {
  getResolvedPolicyPaths(): ResolvedPolicyPaths;
}

export interface ConfigStoreDeps {
  agentDir: string;
  policyPaths: ResolvedPolicyPathProvider;
  logger: DebugReviewLogger;
  /** The pure-reader core's words, which a `commandEffects` declaration cannot override. */
  coreCommandWords: ReadonlySet<string>;
  /** The wrapper command names, whose arguments no `commandEffects` declaration describes. */
  wrapperCommandWords: ReadonlySet<string>;
}

/**
 * Owns the mutable extension config and the operations that read/write it.
 *
 * Replaces the three `(runtime, …)` config free functions
 * (`refreshExtensionConfig`, `saveExtensionConfig`, `logResolvedConfigPaths`)
 * with methods that privately own `config` and the issue list the last load
 * produced.
 *
 * Implements {@link ConfigReader} so consumers that only read the current config
 * can depend on the narrow interface rather than the full class.
 */
export class ConfigStore
  implements SessionConfigStore, CommandConfigStore, ConfigIssueSource
{
  private config: PermissionSystemExtensionConfig;
  private configIssues: readonly string[] = [];
  private lastLoad: Parameters<ConfigStore["refresh"]> = [undefined, false];
  // Held beside the runtime config rather than on it: `refresh()` rebuilds the
  // config through `normalizePermissionSystemConfig`, which would drop it.
  private declared: DeclaredCommandEffects = NO_DECLARED_COMMAND_EFFECTS;

  constructor(private readonly deps: ConfigStoreDeps) {
    this.config = { ...DEFAULT_EXTENSION_CONFIG };
  }

  /** Return the current extension config. */
  current(): PermissionSystemExtensionConfig {
    return this.config;
  }

  /**
   * The user's `commandEffects` declarations as of the last {@link refresh},
   * each stamped with the scope that declared it.
   */
  declaredCommandEffects(): DeclaredCommandEffects {
    return this.declared;
  }

  /**
   * What is wrong with the config as of the last {@link refresh}.
   *
   * Every issue `loadAndMergeConfigs` collects: a legacy-file notice, a zod
   * field violation, and the cross-cutting detectors (a permissive bash
   * fallback, a deprecated preview cap, a refused dialog-key binding).
   *
   * This store answers; `ConfigIssueReporter` decides whether the operator has
   * heard it yet (#933). Not to be confused with
   * `PermissionResolver.getPolicyIssues(agentName?)`, which answers for the
   * *policy* files rather than the extension config.
   */
  getConfigIssues(): readonly string[] {
    return this.configIssues;
  }

  /**
   * Reload merged config from disk.
   *
   * `cwd` scopes the project-level lookup; omit it when no session cwd is
   * known yet (the factory-time priming load).
   * When `projectTrusted` is `false`, the project scope is withheld so an
   * untrusted repository's runtime config (`yoloMode`, `permissionReviewLog`,
   * …) cannot loosen the operator's global config (#644).
   *
   * Takes no `ExtensionContext` on purpose: a load that holds one acquires UI
   * side effects it cannot honor when there is no session yet, which is how a
   * config warning came to be recorded as delivered without being shown
   * (#933). `PermissionSession.refreshConfig` syncs the status bar and
   * `ConfigIssueReporter` tells the operator; this reads files and answers
   * questions about them.
   */
  refresh(cwd: string | undefined, projectTrusted: boolean): void {
    this.lastLoad = [cwd, projectTrusted];
    const mergeResult = loadAndMergeConfigs(
      this.deps.agentDir,
      cwd ?? "",
      EXTENSION_ROOT,
      { includeProjectScope: projectTrusted },
    );
    // Of a project config further up, `yoloMode: false` is the one setting read.
    for (const {
      path,
      onlyRestricts,
    } of this.deps.policyPaths.getResolvedPolicyPaths()) {
      if (!onlyRestricts || !path) continue;
      const { config, issues } = readRepoConfig(path);
      mergeResult.issues.push(...issues);
      if (config.yoloMode === false) mergeResult.merged.yoloMode = false;
    }
    const runtimeConfig = normalizePermissionSystemConfig(mergeResult.merged);
    this.config = runtimeConfig;
    this.declared = mergeResult.declaredCommandEffects;

    const ignoredDeclarations = [
      detectShadowedCommandEffects(this.declared, this.deps.coreCommandWords),
      detectWrapperCommandEffects(this.declared, this.deps.wrapperCommandWords),
    ].filter((issue) => issue !== undefined);
    this.configIssues = [...mergeResult.issues, ...ignoredDeclarations];

    const warning =
      mergeResult.issues.length > 0 ? mergeResult.issues.join("\n") : undefined;

    this.deps.logger.debug("config.loaded", {
      warning: warning ?? null,
      debugLog: runtimeConfig.debugLog,
      permissionReviewLog: runtimeConfig.permissionReviewLog,
      yoloMode: runtimeConfig.yoloMode,
      projectTrusted,
    });
  }

  yoloModeFile(): string | undefined {
    this.refresh(...this.lastLoad);
    const above = this.deps.policyPaths
      .getResolvedPolicyPaths()
      .flatMap(({ path, onlyRestricts }) =>
        onlyRestricts && path ? [path] : [],
      )
      .find((path) => readRepoConfig(path).config.yoloMode === false);
    const [cwd, projectTrusted] = this.lastLoad;
    if (above || !cwd || !projectTrusted) return above;
    return [getProjectConfigPath(cwd), getLegacyProjectPolicyPath(cwd)].find(
      (path) => loadUnifiedConfig(path).config.yoloMode !== undefined,
    );
  }

  /**
   * Save the given runtime knobs to the global config file, then reload, since
   * a project config may still decide one of them, and sync UI status.
   *
   * Returns whether the file was written; a failure has already been
   * reported to the operator through `ctx`.
   */
  save(
    knobs: Partial<RuntimeKnobValues>,
    ctx: ExtensionCommandContext,
  ): boolean {
    const globalPath = getGlobalConfigPath(this.deps.agentDir);
    const written = Object.fromEntries(
      Object.entries(knobs).filter(([key]) => isRuntimeKnob(key)),
    );

    const result = writeConfigValues(globalPath, written);
    if (result.kind === "refused") {
      ctx.ui.notify(refusalNotice(globalPath, result.issues), "error");
      return false;
    }
    if (result.kind === "failed") {
      ctx.ui.notify(
        `Failed to save permission-system config at '${globalPath}': ${result.message}`,
        "error",
      );
      return false;
    }

    this.refresh(...this.lastLoad);
    syncPermissionSystemStatus(ctx, this.config);

    this.deps.logger.debug("config.saved", written);
    return true;
  }

  /**
   * Write the resolved config path set to the review and debug logs.
   *
   * Equivalent to `logResolvedConfigPaths(runtime)`.
   */
  logResolvedPaths(cwd?: string): void {
    const policyPaths = this.deps.policyPaths.getResolvedPolicyPaths();
    const { agentDir } = this.deps;
    const legacyGlobalPolicyDetected = existsSync(
      getLegacyGlobalPolicyPath(agentDir),
    );
    const legacyProjectPolicyDetected = cwd
      ? existsSync(getLegacyProjectPolicyPath(cwd))
      : false;
    const legacyExtConfigPath = getLegacyExtensionConfigPath(EXTENSION_ROOT);
    const newGlobalPath = getGlobalConfigPath(agentDir);
    const legacyExtensionConfigDetected =
      normalize(legacyExtConfigPath) !== normalize(newGlobalPath) &&
      existsSync(legacyExtConfigPath);
    const entry = buildResolvedConfigLogEntry({
      policyPaths,
      legacyGlobalPolicyDetected,
      legacyProjectPolicyDetected,
      legacyExtensionConfigDetected,
    });
    this.deps.logger.review(
      "config.resolved",
      entry as unknown as Record<string, unknown>,
    );
    this.deps.logger.debug(
      "config.resolved",
      entry as unknown as Record<string, unknown>,
    );
  }
}

function refusalNotice(path: string, issues: readonly string[]): string {
  const listed = issues.map((issue) => `- ${issue}`).join("\n");
  return `Refusing to save permission-system settings: '${path}' has problems a save would overwrite. Fix them by hand, then try again:\n${listed}`;
}
