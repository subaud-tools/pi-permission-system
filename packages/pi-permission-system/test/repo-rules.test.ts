/**
 * The project rules of the repo's top and of a worktree's main checkout, driven
 * through the real factory over checkouts git itself made.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUBAGENT_ENV_HINT_KEYS } from "#src/authority/permission-forwarding";
import {
  getGlobalConfigPath,
  getGlobalLogsDir,
  getProjectConfigPath,
  REVIEW_LOG_FILENAME,
} from "#src/config/config-paths";
import { findRepoTops } from "#src/config/repo-tops";
import piPermissionSystemExtension from "#src/index";
import { getPermissionsService } from "#src/service";
import { makePromptOptions } from "#test/helpers/handler-fixtures";
import { makeFakePi } from "#test/helpers/make-fake-pi";
import { createTmpFixture, type TmpFixture } from "#test/helpers/tmp-fixture";

let fixture: TmpFixture;
let root: string;
let agentDir: string;
let repo: string;

function git(cwd: string, ...args: string[]): void {
  const identity = ["-c", "user.name=x", "-c", "user.email=x@x"];
  const files = ["-c", "protocol.file.allow=always"];
  execFileSync("git", [...identity, ...files, ...args], {
    cwd,
    stdio: "pipe",
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function makeRepo(path: string): string {
  mkdirSync(join(path, "src"), { recursive: true });
  git(path, "init", "-q");
  git(path, "commit", "-q", "--allow-empty", "-m", "x");
  return path;
}

function write(path: string, config: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof config === "string" ? config : JSON.stringify(config),
  );
}

const writeHome = (config: unknown): void =>
  write(getGlobalConfigPath(agentDir), config);
const writeProject = (dir: string, config: unknown): void =>
  write(getProjectConfigPath(dir), config);
const bash = (rules: Record<string, string>) => ({
  permission: { bash: rules },
});

interface Session {
  /** The extension's answer: `allow`, `ask`, or `deny`. */
  answer(toolName: string, input: Record<string, unknown>): Promise<string>;
  run(command: string): Promise<string>;
  turn(): Promise<void>;
  show(): Promise<string>;
  notified: string[];
}

async function start(
  cwd: string,
  options: { trusted?: boolean; approve?: string } = {},
): Promise<Session> {
  mkdirSync(cwd, { recursive: true });
  const notified: string[] = [];
  const prompts: string[] = [];
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => options.trusted ?? true,
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => "repo-rules",
      getSessionDir: () => cwd,
      getSessionName: () => undefined,
    },
    ui: {
      notify: (message: string) => notified.push(message),
      setStatus: () => {},
      input: () => Promise.resolve(undefined),
      select: (title: string, choices: string[]) => {
        prompts.push(title);
        const { approve } = options;
        return Promise.resolve(
          approve ? choices.find((c) => c.includes(approve)) : "No",
        );
      },
    },
  };
  const pi = makeFakePi();
  piPermissionSystemExtension(pi as unknown as ExtensionAPI);
  await pi.fire("session_start", { reason: "start" }, ctx);
  const answer: Session["answer"] = async (toolName, input) => {
    prompts.length = 0;
    const result = (await pi.fire(
      "tool_call",
      { toolName, toolCallId: "call", input },
      ctx,
    )) as { block?: boolean } | undefined;
    if (prompts.length > 0) return "ask";
    return result?.block ? "deny" : "allow";
  };
  return {
    answer,
    run: (command) => answer("bash", { command }),
    turn: async () => {
      const systemPromptOptions = makePromptOptions({ cwd });
      await pi.fire(
        "before_agent_start",
        { systemPrompt: "", systemPromptOptions },
        ctx,
      );
    },
    show: async () => {
      const command = pi.commands.get("permission-system") as {
        handler: (args: string, ctx: unknown) => Promise<void>;
      };
      await command.handler("show", ctx);
      return notified.at(-1) ?? "";
    },
    notified,
  };
}

beforeEach(() => {
  for (const key of SUBAGENT_ENV_HINT_KEYS) vi.stubEnv(key, undefined);
  fixture = createTmpFixture();
  root = realpathSync(fixture.dir("pi-perm-repo-rules-"));
  agentDir = join(root, "agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
  repo = makeRepo(join(root, "repo"));
  writeHome({ permission: { "*": "allow", bash: { "*": "allow" } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fixture.cleanup();
});

describe("where the project's rules are read from", () => {
  it("reads the repo's top from a folder in it", async () => {
    writeProject(repo, bash({ "rm *": "deny", "mv *": "ask" }));
    const session = await start(join(repo, "src"));

    expect(await session.run("rm x")).toBe("deny");
    expect(await session.run("mv x y")).toBe("ask");
    expect(await session.run("ls")).toBe("allow");
  });

  it("reads the main checkout's top from a worktree and a folder in it", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const worktree = join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);

    expect(await (await start(worktree)).run("rm x")).toBe("deny");

    writeProject(worktree, bash({ "mv *": "deny" }));
    const inside = await start(join(worktree, "src"));
    expect(await inside.run("rm x")).toBe("deny");
    expect(await inside.run("mv x y")).toBe("deny");
  });

  it("reads a nested repo's own top alone", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const nested = makeRepo(join(repo, "nested"));
    writeProject(nested, bash({ "mv *": "deny" }));
    const session = await start(join(nested, "src"));

    expect(await session.run("mv x y")).toBe("deny");
    expect(await session.run("rm x")).toBe("allow");
  });

  it("reads a submodule's own top alone", async () => {
    git(repo, "submodule", "add", "-q", makeRepo(join(root, "lib")), "lib");
    writeProject(repo, bash({ "rm *": "deny" }));
    writeProject(join(repo, "lib"), bash({ "mv *": "deny" }));
    const session = await start(join(repo, "lib", "deep"));

    expect(await session.run("mv x y")).toBe("deny");
    expect(await session.run("rm x")).toBe("allow");
  });

  it("reads the started folder alone outside a repo", async () => {
    const plain = join(root, "plain");
    writeProject(plain, bash({ "rm *": "deny" }));
    writeProject(join(plain, "sub"), bash({ "mv *": "deny" }));
    const session = await start(join(plain, "sub"));

    expect(await session.run("mv x y")).toBe("deny");
    expect(await session.run("rm x")).toBe("allow");
  });
});

describe("findRepoTops on the layouts git allows", () => {
  it("finds no main checkout behind a bare repo's worktree", () => {
    const bare = join(root, "bare.git");
    git(root, "clone", "-q", "--bare", repo, bare);
    const worktree = join(root, "from-bare");
    git(bare, "worktree", "add", "-q", worktree);

    expect(findRepoTops(worktree)).toEqual({ tops: [worktree], files: [] });
  });

  it("finds a worktree's own top once its main checkout is gone", () => {
    const worktree = join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    rmSync(repo, { recursive: true });
    mkdirSync(join(worktree, "src"));

    expect(findRepoTops(join(worktree, "src")).files).toEqual([
      getProjectConfigPath(worktree),
    ]);
  });

  it("follows a relative .git file", () => {
    const worktree = join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    writeFileSync(
      join(worktree, ".git"),
      "gitdir: ../repo/.git/worktrees/worktree\n",
    );

    expect(findRepoTops(worktree).files).toEqual([getProjectConfigPath(repo)]);
  });

  it.each([
    ["empty", ""],
    ["no gitdir", "nonsense"],
    ["a gitdir that is not there", "gitdir: /nowhere/.git/worktrees/x\n"],
  ])("stops at a broken .git file: %s", (_name, content) => {
    const dir = fixture.subdir(repo, "broken");
    writeFileSync(join(dir, ".git"), content);

    expect(findRepoTops(dir)).toEqual({ tops: [dir], files: [] });
  });

  it("passes a .git folder that is no repo, as git does", () => {
    const dir = fixture.subdir(repo, "broken");
    mkdirSync(join(dir, ".git"));

    expect(findRepoTops(dir).files).toEqual([getProjectConfigPath(repo)]);
  });

  it("finds nothing for a folder that is not there", () => {
    expect(findRepoTops(join(root, "absent"))).toEqual({ tops: [], files: [] });
  });
});

describe("what a file further up can do", () => {
  it("restricts whatever pi says about trust", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    writeProject(join(repo, "src"), bash({ "ls *": "deny" }));
    const session = await start(join(repo, "src"), { trusted: false });

    expect(await session.run("rm x")).toBe("deny");
    expect(await session.run("ls x")).toBe("allow");
  });

  it.each([true, false])("never allows, trusted: %s", async (trusted) => {
    writeHome({
      permission: { "*": "ask", bash: { "*": "ask", "rm *": "deny" } },
    });
    writeProject(repo, {
      yoloMode: true,
      permission: { "*": "allow", bash: { "*": "allow" } },
    });
    const session = await start(join(repo, "src"), { trusted });

    expect(await session.run("ls")).toBe("ask");
    expect(await session.run("rm x")).toBe("deny");
    expect(await session.answer("write", { path: "x" })).toBe("ask");
  });

  it("holds the strictest of the project's files, either way round", async () => {
    writeProject(repo, bash({ "a *": "deny", "b *": "allow", "c *": "ask" }));
    const inner = bash({ "a *": "allow", "b *": "deny", "c *": "allow" });
    writeProject(join(repo, "src"), inner);
    const session = await start(join(repo, "src"));

    expect(await session.run("a x")).toBe("deny");
    expect(await session.run("b x")).toBe("deny");
    expect(await session.run("c x")).toBe("ask");
  });

  it("keeps an exception inside one file", async () => {
    writeProject(repo, bash({ "git *": "deny", "git status": "allow" }));
    const session = await start(join(repo, "src"));

    expect(await session.run("git status")).toBe("allow");
    expect(await session.run("git push")).toBe("deny");
  });

  it("keeps the started folder's Allowed over home where the top is silent", async () => {
    writeHome(bash({ "*": "deny" }));
    writeProject(repo, bash({ "rm *": "deny" }));
    writeProject(join(repo, "src"), bash({ "ls *": "allow" }));
    const session = await start(join(repo, "src"));

    expect(await session.run("ls x")).toBe("allow");
  });

  it("gives way to home's agent file, as the started folder's does", async () => {
    writeProject(repo, { permission: { write: "deny" } });
    write(
      join(agentDir, "agents", "helper.md"),
      "---\npermission:\n  write: allow\n---\n",
    );
    await start(join(repo, "src"));
    const service = getPermissionsService("repo-rules");

    expect(service?.getToolPermission("write")).toBe("deny");
    expect(service?.getToolPermission("write", "helper")).toBe("allow");
  });

  it("lets a session approval answer an Asks of the top, once", async () => {
    writeProject(repo, bash({ "mv *": "ask" }));
    const session = await start(join(repo, "src"), { approve: "session" });

    expect(await session.run("mv x y")).toBe("ask");
    expect(await session.run("mv x y")).toBe("allow");
  });

  it("matches a relative path from the top it is written for", async () => {
    const worktree = join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    writeProject(repo, {
      permission: {
        path: { "secrets/*": "deny", "src/*": "deny", "docs/*": "allow" },
      },
    });

    for (const top of [repo, worktree]) {
      const session = await start(join(top, "src"));
      const read = (path: string) => session.answer("read", { path });
      expect(await read(join(top, "secrets/key"))).toBe("deny");
      expect(await read("../secrets/key")).toBe("deny");
      expect(await session.run("cat ../secrets/key")).toBe("deny");
      expect(await read("docs/x")).toBe("deny");
      expect(await read("../docs/x")).toBe("allow");
    }
    const atWorktree = await start(worktree);
    for (const path of ["secrets/key", join(repo, "secrets/key")]) {
      expect(await atWorktree.answer("read", { path })).toBe("deny");
    }
  });

  it("answers the tool queries with it", async () => {
    writeProject(repo, {
      permission: {
        write: "deny",
        bash: { "*": "deny" },
        mcp: { "mcp__docs__*": "deny" },
      },
    });
    writeProject(join(repo, "src"), bash({ "ls *": "allow" }));
    await start(join(repo, "src"));
    const service = getPermissionsService("repo-rules");

    expect(service?.getToolPermission("write")).toBe("deny");
    expect(service?.getToolPermission("read")).toBe("allow");
    expect(service?.getToolPermission("mcp__docs__find")).toBe("deny");
    expect(service?.isToolFullyDenied("mcp__docs__find")).toBe(true);
    expect(service?.isToolFullyDenied("bash")).toBe(true);
    expect(service?.isToolFullyDenied("read")).toBe(false);
  });
});

describe("the other settings of a file further up", () => {
  const asks = { permission: { "*": "ask" } };

  it("turns never-asks off and never on", async () => {
    writeHome({ ...asks, yoloMode: true });
    writeProject(join(repo, "src"), { yoloMode: true });
    expect(await (await start(join(repo, "src"))).run("ls")).toBe("allow");

    writeProject(repo, { yoloMode: false });
    expect(await (await start(join(repo, "src"))).run("ls")).toBe("ask");
  });

  it("reads no other setting, and no agent file", async () => {
    const outside = fixture.subdir(root, "outside");
    writeHome({
      piInfrastructureReadPaths: [outside],
      permission: { "*": "allow", external_directory: "ask" },
    });
    writeProject(repo, { piInfrastructureReadPaths: [] });
    write(
      join(repo, ".pi", "agents", "helper.md"),
      "---\npermission:\n  bash: deny\n---\n",
    );
    const session = await start(join(repo, "src"));

    const path = join(outside, "x");
    expect(await session.answer("read", { path })).toBe("allow");
    const service = getPermissionsService("repo-rules");
    expect(service?.getToolPermission("bash", "helper")).toBe("allow");
  });
});

describe("a file further up that says nothing usable", () => {
  it.each([
    ["not JSON", "{"],
    ["an answer it doesn't know", bash({ "rm *": "never" })],
  ])("is reported by name and floors Allowed to Asks: %s", async (_n, text) => {
    writeProject(repo, text);
    const session = await start(join(repo, "src"), { trusted: false });

    expect(await session.run("ls")).toBe("ask");
    const said = session.notified.join("\n");
    expect(said).toContain(getProjectConfigPath(repo));
    expect(said).toContain("Invalid project configuration detected");
  });

  it.skipIf(process.getuid?.() === 0)(
    "is reported when its folder can't be opened",
    async () => {
      writeProject(repo, bash({ "rm *": "deny" }));
      chmodSync(join(repo, ".pi"), 0o000);
      const session = await start(join(repo, "src"));
      chmodSync(join(repo, ".pi"), 0o755);

      expect(session.notified.join("\n")).toContain(getProjectConfigPath(repo));
    },
  );

  it("is reported when it is a link to nothing", async () => {
    mkdirSync(dirname(getProjectConfigPath(repo)), { recursive: true });
    fixture.symlink(
      dirname(getProjectConfigPath(repo)),
      "config.json",
      join(root, "gone.json"),
    );
    const session = await start(join(repo, "src"));

    expect(await session.run("ls")).toBe("ask");
    expect(session.notified.join("\n")).toContain(getProjectConfigPath(repo));
  });
});

describe("a file that is no regular file of a sane size", () => {
  const pipe = (path: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    execFileSync("mkfifo", [path]);
    return path;
  };

  it.each([
    ["a pipe", pipe],
    [
      "a folder",
      (path: string) => {
        mkdirSync(path, { recursive: true });
      },
    ],
    [
      "too large",
      (path: string) => {
        write(path, `{}${" ".repeat(1024 * 1024)}`);
      },
    ],
  ])("is unreadable as the config: %s", async (_name, make) => {
    make(getProjectConfigPath(repo));
    const session = await start(join(repo, "src"));

    expect(await session.run("ls")).toBe("ask");
    expect(session.notified.join("\n")).toContain(getProjectConfigPath(repo));
  });

  it("is read through a link to a regular file", async () => {
    const real = join(root, "real.json");
    write(real, bash({ "rm *": "deny" }));
    const path = getProjectConfigPath(repo);
    mkdirSync(dirname(path), { recursive: true });
    fixture.symlink(dirname(path), "config.json", real);

    const session = await start(join(repo, "src"));
    expect(await session.run("rm x")).toBe("deny");
    expect(await session.run("ls")).toBe("allow");
  });

  it("is reported as a .git, and the repo around it still holds", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const path = pipe(join(repo, "src", ".git"));
    const session = await start(join(repo, "src"));

    expect(await session.run("rm x")).toBe("deny");
    expect(await session.run("ls")).toBe("ask");
    expect(session.notified.join("\n")).toContain(path);
  });

  it("is reported as a commondir", async () => {
    const worktree = join(root, "worktree");
    git(repo, "worktree", "add", "-q", worktree);
    const path = join(repo, ".git", "worktrees", "worktree", "commondir");
    rmSync(path);
    pipe(path);
    const session = await start(worktree);

    expect(await session.run("ls")).toBe("ask");
    expect(session.notified.join("\n")).toContain(path);
  });
});

describe("a session that is running", () => {
  it("goes by a change to the file further up", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const session = await start(join(repo, "src"));
    const path = getProjectConfigPath(repo);
    write(path, { ...bash({ "mv *": "deny" }), yoloMode: false });
    utimesSync(path, new Date(), new Date(Date.now() + 5000));

    expect(await session.run("rm x")).toBe("allow");
    expect(await session.run("mv x y")).toBe("deny");
  });

  it("goes by a file replaced with one of the same age", async () => {
    const path = getProjectConfigPath(repo);
    const age = new Date(2020, 1, 1);
    write(path, bash({ "rm *": "deny" }));
    utimesSync(path, age, age);
    const session = await start(join(repo, "src"));
    expect(await session.run("rm x")).toBe("deny");

    write(`${path}.new`, bash({ "mv *": "deny" }));
    utimesSync(`${path}.new`, age, age);
    renameSync(`${path}.new`, path);
    expect(await session.run("rm x")).toBe("allow");
    expect(await session.run("mv x y")).toBe("deny");
  });

  it("floors Allowed while the file is unusable, and lifts that", async () => {
    const path = getProjectConfigPath(repo);
    const session = await start(join(repo, "src"));
    expect(await session.run("ls")).toBe("allow");

    mkdirSync(dirname(path), { recursive: true });
    fixture.symlink(dirname(path), "config.json", join(root, "gone.json"));
    expect(await session.run("ls")).toBe("ask");

    rmSync(path);
    expect(await session.run("ls")).toBe("allow");

    write(path, "{");
    expect(await session.run("ls")).toBe("ask");

    write(path, bash({ "rm *": "deny" }));
    expect(await session.run("ls")).toBe("allow");
    expect(await session.run("rm x")).toBe("deny");
  });

  it.skipIf(process.getuid?.() === 0)(
    "sees the file, or its folder, lose and regain its permissions",
    async () => {
      const path = getProjectConfigPath(repo);
      write(path, bash({ "rm *": "deny" }));
      const session = await start(join(repo, "src"));
      rmSync(path);
      expect(await session.run("ls")).toBe("allow");
      chmodSync(join(repo, ".pi"), 0o000);
      const absentThenUnreadable = await session.run("ls");
      chmodSync(join(repo, ".pi"), 0o755);
      expect(absentThenUnreadable).toBe("ask");
      write(path, bash({ "rm *": "deny" }));

      for (const target of [path, join(repo, ".pi")]) {
        expect(await session.run("ls")).toBe("allow");
        chmodSync(target, 0o000);
        const unreadable = await session.run("ls");
        chmodSync(target, 0o755);
        expect(unreadable).toBe("ask");
      }
      expect(await session.run("ls")).toBe("allow");
      expect(await session.run("rm x")).toBe("deny");
    },
  );

  it("looks for the repo once, not on every turn", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const session = await start(join(repo, "src"));
    renameSync(join(repo, ".git"), join(repo, "not-git"));
    await session.turn();

    expect(await session.run("rm x")).toBe("deny");
  });

  it("names the files it goes by in the log and in show", async () => {
    writeProject(repo, bash({ "rm *": "deny" }));
    const session = await start(join(repo, "src"));

    const log = join(getGlobalLogsDir(agentDir), REVIEW_LOG_FILENAME);
    const resolved = readFileSync(log, "utf-8")
      .split("\n")
      .find((line) => line.includes("config.resolved"));
    const { scopes } = JSON.parse(resolved ?? "{}") as { scopes: unknown };
    const path = getProjectConfigPath(repo);
    expect(scopes).toContainEqual({
      name: "project",
      path,
      exists: true,
      onlyRestricts: true,
    });
    expect(await session.show()).toContain(
      `only restricts, ${path}: bash["rm *"]=deny (project)`,
    );
  });
});
