import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

export const AgentKind = Type.Union([
  Type.Literal("claude"),
  Type.Literal("codex"),
  Type.Literal("pi"),
  Type.Literal("agy"),
  Type.Literal("opencode"),
  Type.Literal("copilot"),
]);
export type AgentKind = Static<typeof AgentKind>;

export const AccessMode = Type.Union([
  Type.Literal("write"),
  Type.Literal("inspect"),
  Type.Literal("read"),
]);
export type AccessMode = Static<typeof AccessMode>;

const LaunchPolicySchema = Type.Object({
  access: Type.Union([AccessMode, Type.Literal("yolo")]),
  permissions: Type.String(),
  flags: Type.Array(Type.String()),
  shell: Type.Union([
    Type.Literal("enabled"),
    Type.Literal("disabled"),
    Type.Literal("read-only"),
    Type.Literal("plan"),
  ]),
  tools: Type.String(),
});
export type LaunchPolicy = Static<typeof LaunchPolicySchema>;

export const LayoutMode = Type.Union([
  Type.Literal("drawer"),
  Type.Literal("split"),
  Type.Literal("tab"),
]);
export type LayoutMode = Static<typeof LayoutMode>;

export const WorkerLifecycle = Type.Union([Type.Literal("ephemeral"), Type.Literal("persistent")]);
export type WorkerLifecycle = Static<typeof WorkerLifecycle>;

const WorkerStatus = Type.Union([
  Type.Literal("starting"),
  Type.Literal("working"),
  Type.Literal("waiting"),
  Type.Literal("idle"),
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("cancelled"),
  Type.Literal("taken_over"),
]);
export type WorkerStatus = Static<typeof WorkerStatus>;

const TurnOutcome = Type.Union([
  Type.Literal("completed"),
  Type.Literal("incomplete"),
  Type.Literal("aborted"),
  Type.Literal("failed"),
]);
export type TurnOutcome = Static<typeof TurnOutcome>;

export const EffortLevel = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
export type EffortLevel = Static<typeof EffortLevel>;

const RexLocationSchema = Type.Object({
  sessionId: Type.String(),
  windowId: Type.Union([Type.String(), Type.Null()]),
  blockId: Type.String(),
  layerId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type RexLocation = Static<typeof RexLocationSchema>;

const WorktreeInfoSchema = Type.Object({
  path: Type.String(),
  branch: Type.String(),
  base: Type.String(),
  repository: Type.String(),
  cwdNote: Type.Optional(Type.String()),
  diffStat: Type.Optional(Type.String()),
  keptReason: Type.Optional(Type.String()),
  removedAt: Type.Optional(Type.Number()),
});
export type WorktreeInfo = Static<typeof WorktreeInfoSchema>;

const WaitingInfoSchema = Type.Object({
  kind: Type.String(),
  title: Type.String(),
  since: Type.String(),
});
export type WaitingInfo = Static<typeof WaitingInfoSchema>;

export const WorkerRecordSchema = Type.Object({
  version: Type.Literal(1),
  id: Type.String(),
  name: Type.String(),
  agent: AgentKind,
  lifecycle: WorkerLifecycle,
  access: AccessMode,
  launchPolicy: Type.Optional(LaunchPolicySchema),
  layout: LayoutMode,
  startMinimized: Type.Boolean(),
  keepOpen: Type.Boolean(),
  model: Type.Union([Type.String(), Type.Null()]),
  effort: Type.Union([EffortLevel, Type.Null()]),
  cwd: Type.String(),
  repoRoot: Type.Union([Type.String(), Type.Null()]),
  parentSessionId: Type.Union([Type.String(), Type.Null()]),
  parentWindowId: Type.Union([Type.String(), Type.Null()]),
  parentBlockId: Type.Union([Type.String(), Type.Null()]),
  parentWorkerId: Type.Union([Type.String(), Type.Null()]),
  host: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  depth: Type.Integer({ minimum: 1 }),
  rex: Type.Union([RexLocationSchema, Type.Null()]),
  worktree: Type.Optional(WorktreeInfoSchema),
  continuedWorktree: Type.Optional(
    Type.Object({
      path: Type.String(),
      branch: Type.String(),
    }),
  ),
  continueFrom: Type.Union([Type.String(), Type.Null()]),
  status: WorkerStatus,
  turnSeq: Type.Integer({ minimum: 1 }),
  sessionId: Type.Union([Type.String(), Type.Null()]),
  transcriptPath: Type.Union([Type.String(), Type.Null()]),
  waiting: Type.Union([WaitingInfoSchema, Type.Null()]),
  diagnostic: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.Number(),
  updatedAt: Type.Number(),
  finishedAt: Type.Union([Type.Number(), Type.Null()]),
});
export type WorkerRecord = Static<typeof WorkerRecordSchema>;

export const TurnPointerSchema = Type.Object({
  seq: Type.Integer({ minimum: 1 }),
  startedAt: Type.Number(),
  promptFile: Type.String(),
  background: Type.Optional(Type.Boolean()),
});
export type TurnPointer = Static<typeof TurnPointerSchema>;

export const TurnResultSchema = Type.Object({
  version: Type.Literal(1),
  workerId: Type.String(),
  seq: Type.Integer({ minimum: 1 }),
  outcome: TurnOutcome,
  assistantText: Type.String(),
  permissionMode: Type.Optional(Type.String()),
  reason: Type.Union([Type.String(), Type.Null()]),
  sessionId: Type.Union([Type.String(), Type.Null()]),
  transcriptPath: Type.Union([Type.String(), Type.Null()]),
  finishedAt: Type.Number(),
});
export type TurnResult = Static<typeof TurnResultSchema>;

export const ConfigSchema = Type.Object(
  {
    maxConcurrent: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
    defaultLayout: Type.Optional(LayoutMode),
    localYolo: Type.Optional(Type.Boolean()),
    piNotifications: Type.Optional(
      Type.Union([Type.Literal("compact"), Type.Literal("full"), Type.Literal("silent")]),
    ),
    piAutoWake: Type.Optional(Type.Boolean()),
    suppressDoneNotifications: Type.Optional(Type.Boolean()),
    startMinimized: Type.Optional(Type.Boolean()),
    keepOpen: Type.Optional(Type.Boolean()),
    keepWorkersForDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
  },
  { additionalProperties: false },
);

export type Config = Required<Static<typeof ConfigSchema>>;

export const DEFAULT_CONFIG: Config = {
  maxConcurrent: 6,
  maxDepth: 2,
  defaultLayout: "drawer",
  localYolo: false,
  piNotifications: "compact",
  piAutoWake: true,
  suppressDoneNotifications: true,
  startMinimized: true,
  keepOpen: false,
  keepWorkersForDays: 30,
};

export function parseSchema<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Value.Check(schema, value)) {
    const [first] = Value.Errors(schema, value);
    throw new Error(
      `Invalid schema at ${first?.instancePath || "/"}: ${first?.message ?? "mismatch"}`,
    );
  }
  return value;
}

export function isTerminalStatus(status: WorkerStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "taken_over"
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
