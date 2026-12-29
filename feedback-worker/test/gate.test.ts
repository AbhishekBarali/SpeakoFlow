import { describe, expect, test } from "bun:test";
import { handle, type Env } from "../src/index";
import { parseFeedback, type Feedback } from "../src/feedback";
import {
  HELD_PER_DAY,
  ISSUES_PER_DAY,
  InboxGate,
  UNVERIFIED_ISSUES_PER_DAY,
  askGate,
  gateRequest,
  looksLikeApp,
  type GateNamespace,
} from "../src/gate";

const SYSTEM = {
  app_version: "2.2.0",
  os: "Windows 10.0.26300",
  arch: "x86_64",
  install: "nsis",
};
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
]).toString("base64");

/** A real InboxGate over in-memory storage, reached like the binding is. */
function gate(): GateNamespace {
  const store = new Map<string, unknown>();
  const object = new InboxGate({
    storage: {
      get: async <T>(key: string) =>
        structuredClone(store.get(key)) as T | undefined,
      put: async (key, value) => {
        store.set(key, structuredClone(value));
      },
    },
  });
  return {
    idFromName: (name) => name,
    get: () => ({
      fetch: (url, init) => object.fetch(new Request(url, init)),
    }),
  };
}

function setup(inbox: GateNamespace = gate()) {
  const issues: Array<{ title: string; body: string }> = [];
  const files: Array<{ path: string; text: string }> = [];
  const world = {
    issues,
    files,
    now: new Date("2026-12-29T10:00:00Z"),
    failing: false,
    conflicts: 0,
    send: async (body: Record<string, unknown>) => {
      const env: Env = {
        FEEDBACK_REPO: "owner/feedback",
        GITHUB_TOKEN: "pat",
        INBOX_GATE: inbox,
      };
      return handle(
        new Request("https://feedback.speakoflow.com/v1/feedback", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": "SpeakoFlow/2.2.0",
          },
          body: JSON.stringify({ kind: "bug", ...body }),
        }),
        env,
        {
          now: () => world.now,
          randomId: () => "abc123",
          fetch: async (url, init) => {
            if (world.failing) return new Response("{}", { status: 500 });
            const sent = JSON.parse(init?.body as string);
            if (url.endsWith("/issues")) {
              issues.push(sent);
              return Response.json({ number: issues.length }, { status: 201 });
            }
            if (world.conflicts-- > 0)
              return new Response("{}", { status: 409 });
            files.push({
              path: url.split("/contents/")[1],
              text: Buffer.from(sent.content, "base64").toString("utf8"),
            });
            return Response.json({}, { status: 201 });
          },
        },
      );
    },
  };
  return world;
}

const parsed = (body: Record<string, unknown>): Feedback => {
  const result = parseFeedback({ kind: "bug", ...body });
  if (!result.ok) throw new Error(result.error);
  return result.feedback;
};

describe("which reports look like the app sent them", () => {
  test.each([
    [SYSTEM, true],
    [{ ...SYSTEM, install: "nsis (portable)" }, true],
    [{ ...SYSTEM, os: "macOS 27.0.1", arch: "aarch64", install: "app" }, true],
    [{ ...SYSTEM, os: "CachyOS", install: "unpackaged" }, true],
    [{ ...SYSTEM, arch: "x64" }, false],
    [{ ...SYSTEM, app_version: "{{7*7}}" }, false],
    [{ ...SYSTEM, install: "${env.TOKEN}" }, false],
    [null, false],
  ])("%j is %p", (system, expected) => {
    expect(looksLikeApp(system)).toBe(expected);
  });

  test("a scanner word only counts without believable details", async () => {
    const message = "The probe for my microphone fails";
    expect((await gateRequest(parsed({ message }))).automated).toBe(true);
    expect(
      (await gateRequest(parsed({ message, system: SYSTEM }))).automated,
    ).toBe(false);
  });
});

describe("the daily gate", () => {
  test("a report without app details still becomes an issue", async () => {
    const world = setup();
    const response = await world.send({ message: "cannot download a voice" });
    expect(response.status).toBe(201);
    expect(world.issues).toHaveLength(1);
    expect(world.files).toHaveLength(0);
  });

  test("a scanner's report is kept as a file, not an issue", async () => {
    const world = setup();
    const response = await world.send({
      message: "rate limit probe é",
      attachments: [{ media_type: "image/png", data: PNG }],
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true, attachments_dropped: 1 });
    expect(world.issues).toHaveLength(0);
    expect(world.files).toHaveLength(1);
    expect(world.files[0].path).toBe("held/2026-12/20261229-100000-abc123.md");
    expect(world.files[0].text).toContain("> rate limit probe é");
    expect(world.files[0].text).toContain("Held: looks automated");
  });

  test("the same message twice in a day is one issue", async () => {
    const world = setup();
    await world.send({ message: "It crashed", system: SYSTEM });
    await world.send({ message: " it  CRASHED ", system: SYSTEM });
    expect(world.issues).toHaveLength(1);
    expect(world.files[0].text).toContain("Held: repeat");
  });

  test("reports without details have their own small allowance", async () => {
    const world = setup();
    for (let i = 0; i < 10; i++) await world.send({ message: `flood ${i}` });
    expect(world.issues).toHaveLength(UNVERIFIED_ISSUES_PER_DAY);
    expect(world.issues.at(-1)?.body).toContain("limit for new issues");
    expect(world.issues[0].body).not.toContain("limit for new issues");
    // The flood does not use up the places of people who share details.
    await world.send({ message: "a real bug", system: SYSTEM });
    expect(world.issues).toHaveLength(UNVERIFIED_ISSUES_PER_DAY + 1);
  });

  test("perfectly faked details still stop at the daily limit", async () => {
    const world = setup();
    for (let i = 0; i < 40; i++)
      await world.send({ message: `fake ${i}`, system: SYSTEM });
    expect(world.issues).toHaveLength(ISSUES_PER_DAY);
    expect(world.files).toHaveLength(40 - ISSUES_PER_DAY);
  });

  test("held files are bounded too, and the app is told to wait", async () => {
    const world = setup();
    for (let i = 0; i < HELD_PER_DAY; i++)
      expect((await world.send({ message: "probe" })).status).toBe(201);
    expect((await world.send({ message: "probe" })).status).toBe(503);
    expect(world.files).toHaveLength(HELD_PER_DAY);
  });

  test("a new day starts fresh", async () => {
    const world = setup();
    for (let i = 0; i < 5; i++) await world.send({ message: `flood ${i}` });
    world.now = new Date("2026-12-30T00:00:00Z");
    await world.send({ message: "flood 0" });
    expect(world.issues).toHaveLength(UNVERIFIED_ISSUES_PER_DAY + 1);
  });

  test("a retry after GitHub failed is not a repeat", async () => {
    const world = setup();
    world.failing = true;
    for (let i = 0; i < 5; i++)
      expect((await world.send({ message: "It crashed" })).status).toBe(502);
    world.failing = false;
    await world.send({ message: "It crashed" });
    expect(world.issues).toHaveLength(1);
  });

  test("an outage does not use up the held files", async () => {
    const world = setup();
    world.failing = true;
    for (let i = 0; i < HELD_PER_DAY; i++)
      await world.send({ message: "probe" });
    world.failing = false;
    expect((await world.send({ message: "probe" })).status).toBe(201);
    expect(world.files).toHaveLength(1);
  });

  test("yesterday's requests cannot reset today's counts", async () => {
    const inbox = gate();
    const world = setup(inbox);
    for (let i = 0; i < ISSUES_PER_DAY; i++)
      await world.send({ message: `fake ${i}`, system: SYSTEM });
    const late = await gateRequest(parsed({ message: "late", system: SYSTEM }));
    const yesterday = "2026-12-28";
    await askGate(inbox, late, yesterday, "issue");
    await askGate(inbox, late, yesterday, "hold");
    expect(await askGate(inbox, late, yesterday)).toEqual({
      action: "hold",
      reason: "daily limit",
      day: "2026-12-29",
    });
    await world.send({ message: "one more", system: SYSTEM });
    expect(world.issues).toHaveLength(ISSUES_PER_DAY);
  });

  test("a report delayed past midnight can be retried after a failure", async () => {
    const world = setup();
    await world.send({ message: "first of the new day" });
    world.now = new Date("2026-12-28T23:59:59Z");
    world.failing = true;
    await world.send({ message: "It crashed" });
    world.failing = false;
    world.now = new Date("2026-12-29T00:01:00Z");
    await world.send({ message: "It crashed" });
    expect(world.issues).toHaveLength(2);
    expect(world.files).toHaveLength(0);
  });

  test("a held report survives a write conflict", async () => {
    const world = setup();
    world.conflicts = 2;
    expect((await world.send({ message: "probe" })).status).toBe(201);
    expect(world.files).toHaveLength(1);
  });

  test("a broken gate files the issue anyway", async () => {
    const world = setup({
      idFromName: () => "all",
      get: () => ({
        fetch: async () => {
          throw new Error("down");
        },
      }),
    });
    expect((await world.send({ message: "It crashed" })).status).toBe(201);
    expect(world.issues).toHaveLength(1);
  });
});
