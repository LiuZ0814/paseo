import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravityDesktopProvider, normalizeDesktopCwd } from "./provider.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function launchAgent(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-desktop-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "agy.cjs");
  await writeFile(executable, source);
  return {
    directory,
    executable,
    launch: {
      command: process.execPath,
      args: [executable, "acp", "--app-data-dir", "antigravity"],
      env: {},
    },
  };
}

function isSessionsOrFailure(event: ProviderEvent): boolean {
  return event.type === "sessions" || event.type === "request.failed";
}

describe("createAntigravityDesktopProvider", () => {
  it("registers antigravity-desktop targeting the antigravity app data dir", () => {
    const provider = createAntigravityDesktopProvider();
    expect(provider.id).toBe("antigravity-desktop");
    expect(provider.label).toBe("Antigravity Desktop");
    expect(provider.catalogRefresh).toBe("on_demand");
    expect(provider.command?.slice(1)).toEqual(["acp", "--app-data-dir", "antigravity"]);
  });

  it("reports app data dir and version availability in status", async () => {
    const { launch } = await launchAgent(`
      if (process.argv.includes("--version")) {
        process.stdout.write("1.5.28\\n");
        process.exit(0);
      }
    `);
    const status = await createAntigravityDesktopProvider().status!({ launch });
    expect(status.available).toBe(true);
    expect(status.diagnostic).toContain("App data dir: antigravity");
  });

  it("normalizes desktop URI-encoded session cwds returned over ACP session/list", async () => {
    const rawCwd =
      "/c%3A/Users/lz901/Documents/Projects/%E5%B1%8F%E5%B9%95%E4%BD%BF%E7%94%A8%E6%97%B6%E9%97%B4";
    const { launch } = await launchAgent(`
      const { createInterface } = require("node:readline");
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") {
          send({
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
            },
          });
        } else if (method === "session/list") {
          send({
            id,
            result: {
              sessions: [
                {
                  sessionId: "desktop-session-1",
                  cwd: ${JSON.stringify(rawCwd)},
                  title: "Desktop conversation",
                  updatedAt: "2026-12-07T15:41:13Z",
                },
              ],
            },
          });
        }
      });
    `);

    const connection = await createAntigravityDesktopProvider().connect({
      launch,
      versions: [1],
      capabilities: ["session.list", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({ type: "sessions", requestId: "list-1" });
      await expect
        .poll(() => events.find(isSessionsOrFailure))
        .toMatchObject({ type: "sessions", requestId: "list-1" });

      const sessionsEvent = events.find((event) => event.type === "sessions");
      if (sessionsEvent?.type !== "sessions") throw new Error("Expected sessions event");
      expect(sessionsEvent.sessions).toHaveLength(1);
      expect(sessionsEvent.sessions[0]?.cwd).toBe(normalizeDesktopCwd(rawCwd));
      expect(sessionsEvent.sessions[0]?.title).toBe("Desktop conversation");
    } finally {
      await connection.close();
    }
  });
});

describe("normalizeDesktopCwd", () => {
  it("decodes URI-encoded Windows drive paths", () => {
    expect(
      normalizeDesktopCwd(
        "/c%3A/Users/lz901/Documents/Projects/%E5%B1%8F%E5%B9%95%E4%BD%BF%E7%94%A8%E6%97%B6%E9%97%B4",
        "win32",
      ),
    ).toBe("C:\\Users\\lz901\\Documents\\Projects\\屏幕使用时间");
    expect(
      normalizeDesktopCwd("file:///c%3A/Users/lz901/Documents/Projects/Subs_Trans", "win32"),
    ).toBe("C:\\Users\\lz901\\Documents\\Projects\\Subs_Trans");
    expect(normalizeDesktopCwd("/d%3A/My%20Work/repo", "win32")).toBe("D:\\My Work\\repo");
  });

  it("keeps standard Windows paths, POSIX paths, and empty values intact", () => {
    expect(normalizeDesktopCwd("C:\\Users\\lz901\\paseo", "win32")).toBe("C:\\Users\\lz901\\paseo");
    expect(normalizeDesktopCwd("/Users/dev/project", "darwin")).toBe("/Users/dev/project");
    expect(normalizeDesktopCwd("file:///Users/dev/my%20repo", "darwin")).toBe("/Users/dev/my repo");
    expect(normalizeDesktopCwd("", "win32")).toBe("");
  });
});
