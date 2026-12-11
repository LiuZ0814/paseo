import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderMode,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapToolCall } from "./tool-calls.js";

const APP_DATA_DIR = "antigravity";

const legacySession = z.object({
  version: z.literal(1),
  data: z.object({ conversationId: z.string().min(1) }),
});
const systemPromptCapability = z.object({
  antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }),
});

// agy reports an internal executor failure as assistant text framed "\n⚠ <message>\n" and still
// ends the turn with end_turn (seen on agy 1.5.17 to 1.5.19).
const trailingExecutorError =
  /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
const standaloneExecutorError =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;

// agy 1.5.13 advertises these built-in commands and its invocable skills in one ACP list.
const builtInCommands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

type NativeModeMetadata = Pick<ProviderMode, "permissionTier" | "icon" | "isUnattended">;

const nativeModeMetadata = new Map<string, NativeModeMetadata>([
  ["default", { permissionTier: "safe", icon: "Shield" }],
  ["plan", { permissionTier: "safe", icon: "ShieldEllipsis" }],
  ["accept-edits", { permissionTier: "moderate", icon: "ShieldPlus" }],
  ["auto", { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" }],
]);

const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

const modeMetadataFingerprint = createHash("sha256")
  .update(JSON.stringify([[...nativeModeMetadata.entries()], fullAccessMode]))
  .digest("hex")
  .slice(0, 12);

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map((mode) => {
    const metadata = nativeModeMetadata.get(mode.id);
    return metadata ? { ...mode, ...metadata } : mode;
  });
}

function defaultAgyBinary(): string {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "agy";
}

/**
 * Antigravity Desktop sessions may report URI-encoded workspace paths (such as
 * `/c%3A/Users/.../%E5%B1%8F...` or `file:///c%3A/...`). Normalize them into
 * native local paths so Paseo can display and match workspaces on Windows.
 */
export function normalizeDesktopCwd(
  rawCwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!rawCwd || !rawCwd.trim()) return rawCwd;

  let value = rawCwd.trim();
  const hasFileScheme = value.startsWith("file://");
  if (hasFileScheme) {
    value = value.slice("file://".length);
  }

  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }

  if (platform === "win32") {
    const leadingSlashDrive = /^\/([A-Za-z]):(?:\/(.*))?$/.exec(decoded);
    if (leadingSlashDrive) {
      const [, drive, rest = ""] = leadingSlashDrive;
      if (drive) return path.win32.normalize(`${drive.toUpperCase()}:/${rest}`);
    }
    const forwardSlashDrive = /^([A-Za-z]):\/(.*)$/.exec(decoded);
    if (forwardSlashDrive) {
      const [, drive, rest = ""] = forwardSlashDrive;
      if (drive) return path.win32.normalize(`${drive.toUpperCase()}:/${rest}`);
    }
  }

  return hasFileScheme ? decoded : rawCwd;
}

const antigravityDesktop: AcpTransformer = {
  discover(catalog) {
    return { ...catalog, modes: decorateModes(catalog.modes) };
  },
  config(state) {
    return { ...state, modes: decorateModes(state.modes) };
  },
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn" || !lastAssistantMessage) return null;
    const match =
      trailingExecutorError.exec(lastAssistantMessage) ??
      standaloneExecutorError.exec(lastAssistantMessage);
    return match?.[1] ? { state: "failed", error: { message: match[1] } } : null;
  },
  sessionOpen({ persistence, systemPrompt, agentMetadata }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    const saved = legacySession.safeParse(persistence);
    return {
      sessionId: saved.success ? saved.data.data.conversationId : undefined,
      metadata:
        systemPrompt && systemPromptCapability.safeParse(agentMetadata).success
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined,
    };
  },
  async configure(change, { apply, catalog }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    if (change.target === "model" && change.value) {
      const legacyModel = /^(.*)-(xhigh|high|medium|low|minimal)$/.exec(change.value);
      if (legacyModel) {
        const { models } = catalog();
        const [, model, effort] = legacyModel;
        if (
          model &&
          effort &&
          !models.some((option) => option.id === change.value) &&
          models.some((option) => option.id === model)
        ) {
          await apply({ target: "model", value: model });
          if (catalog().thinkingOptions?.some((option) => option.id === effort)) {
            await apply({ target: "thinking", value: effort });
          }
          return "handled";
        }
      }
    }
    return "pass";
  },
};

const MIN_AGY_VERSION = [1, 5, 1] as const;
const MIN_AGY_VERSION_LABEL = "1.5.1";
const VERSION_CACHE_LIMIT = 32;

const agyVersionCache = new Map<string, string | undefined>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();

function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function agyVersionCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args">,
  prefix: readonly string[],
): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([launch.command, binarySignature, prefix, scriptSignature]);
}

/** The release `agy --version` reports, or its first line when it names no release. */
async function readAgyVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // The launch ends with the `acp` subcommand and its flags; the version comes from the CLI itself.
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const cacheKey = await agyVersionCacheKey(launch, prefix);
  if (cacheKey !== null) {
    if (agyVersionCache.has(cacheKey)) {
      return agyVersionCache.get(cacheKey);
    }
    const existing = agyVersionInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const run = execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
    if (cacheKey !== null) {
      if (agyVersionCache.size >= VERSION_CACHE_LIMIT) agyVersionCache.clear();
      agyVersionCache.set(cacheKey, version);
    }
    return version;
  });
  if (cacheKey !== null) {
    agyVersionInFlight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (agyVersionInFlight.get(cacheKey) === run) agyVersionInFlight.delete(cacheKey);
    }
  }
  return run;
}

const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

// agy 1.5.21 relays a subagent's or workflow worker's approval-gated tool calls onto the parent
// session as `<child-session-uuid>:<call-id>`, and leaves them out of session/load.
const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

function wrapDesktopConnection(connection: ProviderConnection): ProviderConnection {
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    send: (input) => connection.send(input),
    close: () => connection.close(),
    onEvent(listener) {
      return connection.onEvent((event) => {
        if (event.type === "sessions") {
          listener({
            ...event,
            sessions: event.sessions.map((session) => ({
              ...session,
              cwd: normalizeDesktopCwd(session.cwd),
            })),
          });
          return;
        }
        listener(event);
      });
    },
  };
}

export function createAntigravityDesktopProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "antigravity-desktop",
    label: "Antigravity Desktop",
    description: "Antigravity desktop sessions (~/.gemini/antigravity)",
    icon: "icon.svg",
    command: [defaultAgyBinary(), "acp", "--app-data-dir", APP_DATA_DIR],
    acpOptions: {
      // agy 1.5.14 lists thinking options for the selected model only, and none for Orchestrator.
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
      includeToolCall: (toolCall) => !relayedSubagentToolCallId.test(toolCall.id),
      // COMPAT(antigravityAcpV1DeferredTurn): added in v0.18.0, remove once Antigravity CLI supports ACP v2 state_update.
      deferTurnOnRunningTools: {
        keepsTurnOpen(toolCall) {
          const input = toolCall.input;
          if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
          if (input.IsDaemon === true) return false;

          // agy leaves recurring schedules in progress after registering them.
          const recurringSchedule =
            toolCall.name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0;
          return !recurringSchedule;
        },
      },
      autoAcceptMode: {
        mode: fullAccessMode,
        nativeMode: "default",
        default: true,
      },
    },
    transformers: [antigravityDesktop],
  });
  return {
    ...provider,
    async connect(request) {
      const connection = await provider.connect(request);
      return wrapDesktopConnection(connection);
    },
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      return key && `desktop-mode-metadata:${modeMetadataFingerprint}:${key}`;
    },
    docsUrl: "https://paseo.sh/docs/supported-providers/antigravity#troubleshooting",
    installation: {
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const version = await readAgyVersion(launch, signal);
        return version ? { status: "installed", version } : { status: "installed" };
      },
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: `Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.`,
        };
      }
      const signIn = describeSignIn(launch.env);
      const dataDirLine = `App data dir: ${APP_DATA_DIR}`;
      let version: string | undefined;
      try {
        version = await readAgyVersion(launch);
      } catch {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${dataDirLine}\n${signIn}`,
        };
      }
      if (!version) {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${dataDirLine}\n${signIn}`,
        };
      }
      const parsed = parseSemverTriplet(version);
      if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
        return {
          available: false,
          diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update Antigravity CLI to ${MIN_AGY_VERSION_LABEL} or later (earlier versions restrict model access for ACP clients).\n${dataDirLine}\n${signIn}`,
        };
      }
      return { available: true, diagnostic: `${dataDirLine}\n${signIn}` };
    },
  };
}
