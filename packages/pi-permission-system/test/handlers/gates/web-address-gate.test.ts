import { describe, expect, it, vi } from "vitest";
import type { AskEscalator } from "#src/authority/authorizer-selection";
import type { PermissionPromptDecision } from "#src/authority/permission-dialog";
import { ToolCallGatePipeline } from "#src/handlers/gates/tool-call-gate-pipeline";
import { PermissionManager } from "#src/policy/permission-manager";
import { PermissionResolver } from "#src/policy/permission-resolver";
import { renderPromptDialog } from "#src/presentation/dialog-renderer";
import { SessionRules } from "#src/session/session-rules";
import type { ScopeConfig } from "#src/types";
import { DECIDED_BY_HUMAN } from "#test/helpers/decision-fixtures";
import {
  makeGateInputs,
  makeGateRunner,
  makeTcc,
} from "#test/helpers/gate-fixtures";
import { createInMemoryPolicyLoader } from "#test/helpers/manager-harness";

/**
 * The real manager, resolver, session layer, pipeline, and runner, with a
 * human who answers every ask the way `answer` says.
 */
function gateOver(
  permission: ScopeConfig["permission"],
  {
    answer = "approved",
    yolo = false,
  }: { answer?: "approved" | "approved_for_session"; yolo?: boolean } = {},
) {
  const rules = new SessionRules();
  const resolver = new PermissionResolver(
    new PermissionManager({
      policyLoader: createInMemoryPolicyLoader([
        { name: "global", config: { permission }, floorsWhenInvalid: false },
      ]),
      isYoloEnabled: () => yolo,
    }),
    rules,
  );
  const escalate = vi.fn<AskEscalator["escalate"]>().mockResolvedValue({
    approved: true,
    state: answer,
    decidedBy: DECIDED_BY_HUMAN,
  } satisfies PermissionPromptDecision);
  const { runner, deps } = makeGateRunner({
    resolve: (intent) => resolver.resolve(intent),
    recordSessionApproval: (approval) => {
      rules.recordSessionApproval(approval);
    },
    escalate,
    yolo,
  });
  const pipeline = new ToolCallGatePipeline(resolver, makeGateInputs());
  const call = async (toolName: string, input: unknown) =>
    (await pipeline.evaluate(makeTcc({ toolName, input }), runner)).action;
  return {
    call,
    fetch: (url: string) => call("webfetch", { url }),
    escalate,
    reporter: deps.reporter,
    rules,
  };
}

describe("a rule about a website", () => {
  it.each([false, true])(
    "refuses a denied host with the tool's * on allow (yolo mode %s)",
    async (yolo) => {
      const { fetch, escalate } = gateOver(
        { webfetch: { "*": "allow", "https://evil.example/*": "deny" } },
        { yolo },
      );

      expect(await fetch("https://evil.example/x")).toBe("block");
      expect(await fetch("https://good.example/x")).toBe("allow");
      expect(escalate).not.toHaveBeenCalled();
    },
  );

  it("refuses a denied host with the tool's * on ask and yolo mode on", async () => {
    const { fetch } = gateOver(
      { webfetch: { "*": "ask", "https://evil.example/*": "deny" } },
      { yolo: true },
    );

    expect(await fetch("https://evil.example/x")).toBe("block");
  });

  it("runs an allowed host with the tool's * on ask", async () => {
    const { fetch, escalate } = gateOver({
      webfetch: { "*": "ask", "https://github.com/*": "allow" },
    });

    expect(await fetch("https://github.com/a")).toBe("allow");
    expect(escalate).not.toHaveBeenCalled();

    await fetch("https://github.com.evil.example/a");
    await fetch("https://github.com@evil.example/a");
    expect(escalate).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://github.com@evil.example/x",
    "https://evil.example:8443/x",
    "HTTPS://EVIL.Example/x",
    "https://evil.example./x",
    "https://evil.example",
  ])("is not dodged by spelling the host as %s", async (url) => {
    const { fetch } = gateOver({
      webfetch: { "*": "allow", "https://evil.example/*": "deny" },
    });

    expect(await fetch(url)).toBe("block");
  });

  it("lets the last matching rule win, the catch-all included", async () => {
    const { fetch } = gateOver({
      webfetch: { "https://evil.example/*": "deny", "*": "allow" },
    });

    expect(await fetch("https://evil.example/x")).toBe("allow");
  });
});

describe("a call no website rule is about", () => {
  it("decides a tool with no address rule on its *", async () => {
    const url = "https://a.example/x";
    expect(await gateOver({ webfetch: "allow" }).fetch(url)).toBe("allow");
    expect(await gateOver({ webfetch: "deny" }).fetch(url)).toBe("block");
    const asking = gateOver({ webfetch: "ask" });
    await asking.fetch(url);
    expect(asking.escalate).toHaveBeenCalledTimes(1);
  });

  it.each([
    { url: "file:///etc/passwd" },
    { url: "evil.example" },
    { url: 7 },
    { query: "https://evil.example/x" },
  ])(
    "decides %j on the tool's *, approved as the whole tool",
    async (input) => {
      const { call, escalate, rules } = gateOver(
        { webfetch: { "http*": "deny", "*": "ask", "https://*": "deny" } },
        { answer: "approved_for_session" },
      );

      expect(await call("webfetch", input)).toBe("allow");
      expect(escalate).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionLabel: 'Yes, allow tool "webfetch" for this session',
          accessIntent: {
            surface: "webfetch",
            matchValues: ["webfetch"],
            boundaryValue: null,
          },
        }),
      );
      expect(rules.getRuleset().map((rule) => rule.pattern)).toEqual(["*"]);
    },
  );

  it.each(["skill", "read", "mcp", "mcp__web__fetch"])(
    "ignores a url given to %s",
    async (toolName) => {
      const { call } = gateOver({
        [toolName]: { "*": "allow", "https://evil.example/*": "deny" },
        mcp: { "*": "allow", "https://evil.example/*": "deny" },
      });

      expect(await call(toolName, { url: "https://evil.example/x" })).toBe(
        "allow",
      );
    },
  );
});

describe("approving a website for the session", () => {
  const forSession = { answer: "approved_for_session" } as const;

  it("covers that host only, and leaves a denied one refused", async () => {
    const { fetch, escalate, rules } = gateOver(
      { webfetch: { "*": "ask", "https://evil.example/*": "deny" } },
      forSession,
    );

    await fetch("https://a.example/x");
    expect(rules.getRuleset().map((rule) => rule.pattern)).toEqual([
      "https://a.example/*",
    ]);
    expect(await fetch("https://a.example/other?q")).toBe("allow");
    expect(escalate).toHaveBeenCalledTimes(1);

    expect(await fetch("https://evil.example/x")).toBe("block");
    await fetch("https://b.example/x");
    expect(escalate).toHaveBeenCalledTimes(2);
  });

  it("does not open a page of the same site a rule denies", async () => {
    const { fetch } = gateOver(
      { webfetch: { "*": "ask", "https://a.example/private/*": "deny" } },
      forSession,
    );

    expect(await fetch("https://a.example/x")).toBe("allow");
    expect(await fetch("https://a.example/private/x")).toBe("block");
  });

  it("does not open a denied host when what was approved is the whole tool", async () => {
    const { call, fetch } = gateOver(
      { webfetch: { "*": "ask", "https://evil.example/*": "deny" } },
      forSession,
    );

    expect(await call("webfetch", { url: "not an address" })).toBe("allow");
    expect(await fetch("https://b.example/x")).toBe("allow");
    expect(await fetch("https://evil.example/x")).toBe("block");
  });

  it("does not open every host when the approved host holds a wildcard", async () => {
    const { fetch, escalate } = gateOver(
      { webfetch: { "*": "ask" } },
      forSession,
    );

    await fetch("https://*/x");
    await fetch("https://b.example/x");
    expect(escalate).toHaveBeenCalledTimes(2);
  });
});

describe("what records and shows a website ask", () => {
  it("names the address in the prompt, the option, the facts, the log, and the event", async () => {
    const { fetch, escalate, reporter } = gateOver({ webfetch: "ask" });
    const address = "https://evil.example/x";

    await fetch("https://github.com@evil.example:8443/x");

    const details = escalate.mock.calls[0][0];
    expect(details).toMatchObject({
      target: address,
      sessionLabel:
        'Yes, allow webfetch "https://evil.example/*" for this session',
      sessionApproval: {
        grants: [{ surface: "webfetch", pattern: "https://evil.example/*" }],
      },
      accessIntent: { surface: "webfetch", matchValues: [address] },
    });
    expect(
      renderPromptDialog(details.payload, {
        maxRows: 24,
        fieldMaxWidth: 400,
        width: 200,
      }).lines,
    ).toContain(`address : ${address}`);
    expect(reporter.emitDecision).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "webfetch", value: address }),
    );
  });

  it("names the address in the log when a rule refuses it", async () => {
    const { fetch, reporter } = gateOver({
      webfetch: { "*": "allow", "https://evil.example/*": "deny" },
    });

    await fetch("https://evil.example/x");

    expect(reporter.writeReviewLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ target: "https://evil.example/x" }),
    );
  });
});
