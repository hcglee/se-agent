/**
 * se-agent 公共出口：显式导出全部公共 API（Step4 收口）。
 *
 * 分层自上而下：runtime（SEAgent/策略）→ 能力层（protocol/tools/memory/persistence/
 * middleware/observability）→ core/types（契约）。推荐统一从这里 import；
 * 深路径导入（如 ../src/tools/zod-tool.js）仍然可用，教程示例沿用深路径以对照源码分层。
 */

// ---------- 入口：Agent 与编排策略（runtime） ----------
export { SEAgent } from "./runtime/agent.js";
export { ReActStrategy } from "./runtime/strategies/react-strategy.js";
export { PlanExecuteStrategy } from "./runtime/strategies/plan-execute-strategy.js";
export { BackgroundTaskManager } from "./tools/background-tasks.js"; // 后台任务表（BackgroundTaskMiddleware 实例自持；高级用法可自建传入观测）
export type { BackgroundTaskInfo, BackgroundStatus } from "./tools/background-tasks.js";
export type {
  AgentConfig,
  AgentRun,
  AgentRunResult,
  AnyAgent,
  RunOptions,
  RunInput,
  RunStatus,
  RunContext,
  RunWarning,
  AgentState,
  OrchestrationStrategy,
  StrategyContext,
  StrategyDecision,
  StepOutcome,
  SuspendOptions,
} from "./core/types/run.js";

// ---------- 模型（protocol；协议自研，零 LLM SDK 依赖） ----------
export { createModel } from "./protocol/chat-provider.js";
export type { ModelOptions } from "./protocol/chat-provider.js";
export type {
  Model,
  Role,
  ChatMessage,
  ToolCall,
  ToolSchema,
  ToolChoice,
  JsonSchemaObject,
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  LLMCallOptions,
  FinishReason,
  TokenUsage,
} from "./core/types/llm.js";

// ---------- 多模态内容 ----------
export { textContentOf } from "./core/types/content.js";
export type { ContentPart, TextPart, ImageUrlPart, InputAudioPart, CustomPart } from "./core/types/content.js";

// ---------- 工具 ----------
export { createTool } from "./tools/zod-tool.js"; // 工具定义唯一入口（zod 适配）
export { tool, collectTools } from "./tools/zod-tool.js"; // 装饰器风格（同一底层）
export type { ToolMethodOptions, ToolMethodArgs } from "./tools/zod-tool.js";
export { ToolRegistryImpl } from "./tools/registry.js";
export { createKnowledgeSearchTool } from "./tools/knowledge-search.js";
export { createAgentTool } from "./tools/agent-tool.js";
export { createForeignAgent, createRemoteAgent } from "./tools/foreign-agent.js";
export type {
  ForeignAgentResult,
  ForeignAgentHandler,
  ForeignAgentOptions,
  RemoteAgentOptions,
} from "./tools/foreign-agent.js";
export { createTaskTools, BACKGROUND_TASK_GUIDE } from "./tools/task-tools.js";
export { LocalWorkspace, HttpWorkspace, serveWorkspace, createWorkspaceTools, ingestInputFiles, splitInputFiles } from "./tools/workspace.js";
export type { WorkspaceServer } from "./tools/workspace.js";
export type { Workspace } from "./core/types/workspace.js";
export type {
  Tool,
  ToolContext,
  ToolOutput,
  ToolStreamChunk,
  ToolRegistry,
  ToolResult,
  ToolResultState,
  ToolPermission,
  ToolPermissionDecision,
} from "./core/types/tool.js";

// ---------- 内置中间件（一切皆中间件：内置扩展统一 `new XxxMiddleware(...)` 放进 config.middleware 显式挂载） ----------
export { SkillMiddleware } from "./middleware/skill-middleware.js";
export { BackgroundTaskMiddleware } from "./middleware/background-task-middleware.js";
export { MemoryMiddleware } from "./middleware/memory-middleware.js";
export type { MemoryMiddlewareOptions, CompressionConfig } from "./middleware/memory-middleware.js";
export { TodoMiddleware } from "./middleware/todo-middleware.js";
export type { TodoItem } from "./middleware/todo-middleware.js";
export { KnowledgeMiddleware } from "./middleware/knowledge-middleware.js";
export type { KnowledgeMiddlewareOptions } from "./middleware/knowledge-middleware.js";
export { StructuredOutputMiddleware, STRUCTURED_TOOL } from "./middleware/structured-output-middleware.js";
export { GuardrailMiddleware } from "./middleware/guardrail-middleware.js";
export type { GuardrailOptions, GuardrailDecision } from "./middleware/guardrail-middleware.js";
export { CompactionMiddleware, estimateTokensOf, SHRUNK_MARK } from "./middleware/compaction-middleware.js";
export type { CompactionOptions } from "./middleware/compaction-middleware.js";
export { appendToSystem, injectAfterSystem, oncePerRun } from "./middleware/inject.js";

// ---------- 技能（Skills） ----------
export { loadSkills, createSkillTools, skillsGuide, LOAD_SKILL_TOOL } from "./skills/skill.js";
export type { Skill } from "./core/types/skill.js";

// ---------- MCP（Model Context Protocol 接入） ----------
export { createMcpTools } from "./mcp/mcp-tools.js";
export type {
  McpServerOptions,
  McpToolsOptions,
  McpToolsBundle,
  McpResourceInfo,
  McpPromptInfo,
} from "./mcp/mcp-tools.js";

// ---------- A2A（Agent2Agent 协议互操作；组合层：暴露 + 消费） ----------
export { serveA2a, createA2aAgent } from "./a2a/index.js";
export type {
  A2aServer,
  A2aSkillDescriptor,
  ServeA2aOptions,
  A2aAgentOptions,
} from "./a2a/index.js";

// ---------- 智能体团队（Team/Org；组合层：成员任意 AnyAgent，团队与组织自身亦 AnyAgent） ----------
export { createTeam, createTeamTool } from "./team/team.js";
export type {
  TeamMember,
  TeamOptions,
  TeamLike,
  TeamRun,
  TeamRunResult,
  TurnRecord,
  TurnPolicy,
  TurnSelectContext,
  StopWhen,
} from "./team/team.js";
export { createOrg, createOrgTool } from "./team/org.js";
export type {
  OrgMember,
  OrgOptions,
  OrgLike,
  OrgRun,
  OrgRunResult,
  OrgDelegation,
} from "./team/org.js";

// ---------- Super-agent（组合层：DeepSeek Super-agent 核心域——Router/Worker 双层、事件驱动、订阅直通、Mandate 复活） ----------
export { createSuperAgent } from "./superagent/superagent.js";
export type { SuperAgent, SuperAgentOptions } from "./superagent/superagent.js";
export type {
  Trigger,
  Policy,
  GateFn,
  Strength,
  Decision,
  DecisionKind,
  EvalRecord,
  Mandate,
  Ticket,
  TicketStatus,
  TicketEndReason,
  Report,
  ReportStatus,
  Reply,
  ReplyKind,
  SubmitResult,
  Disposition,
} from "./superagent/domain.js";

// ---------- 记忆（一切皆中间件：无独立组件层——对话记忆/压缩内聚在 MemoryMiddleware，RAG 统一 KnowledgeMiddleware） ----------
export { TruncateCompressor, SummarizeCompressor } from "./memory/compressors.js"; // MemoryCompressor 参考实现
export { InMemoryVectorStore } from "./memory/vector/in-memory-store.js";
export { hashEmbedding } from "./memory/vector/embedding.js";
export { cosineSimilarity } from "./memory/vector/cosine.js";
export type { MemoryCompressor, CompressionOutcome, VectorStore, VectorItem, VectorSearchHit } from "./core/types/memory.js";

// ---------- 持久化 ----------
export { JsonFileStore } from "./persistence/json-file-store.js";
export { keepLastRuns } from "./persistence/retention.js"; // RunRetentionPolicy 参考实现
export type { KeepLastRunsOptions } from "./persistence/retention.js";
export type {
  SessionStore,
  PersistedSession,
  PersistedRun,
  PersistedRunInit,
  PendingApproval,
  RunRetentionPolicy,
} from "./core/types/storage.js";

// ---------- 中间件 ----------
export { RetryMiddleware } from "./middleware/retry.js";
export type { RetryOptions } from "./middleware/retry.js";
export type {
  AgentMiddleware,
  RunMiddleware,
  LLMMiddleware,
  ActingMiddleware,
  RunScope,
  LLMCallScope,
  ActingScope,
} from "./core/types/middleware.js";

// ---------- 可观测性 ----------
export { ConsoleLogger, silentLogger } from "./observability/logger.js";
export { EventBusImpl } from "./observability/event-bus.js";
export { TraceRecorder } from "./observability/trace-recorder.js";
export type { Logger, LogLevel, EventBus } from "./core/types/observability.js";
export {
  SEEvent,
  RunStartedEvent,
  StepStartedEvent,
  LLMRequestEvent,
  ReasoningDeltaEvent,
  TextDeltaEvent,
  LLMResponseEvent,
  ToolApprovalRequiredEvent,
  ToolCallStartedEvent,
  ToolResultDeltaEvent,
  ToolCallCompletedEvent,
  RunPausedEvent,
  RunResumedEvent,
  ExternalInputRequiredEvent,
  MessageInjectedEvent,
  StepCompletedEvent,
  HeartbeatEvent,
  RunCompletedEvent,
  RunFailedEvent,
  RunCancelledEvent,
  MemoryCompactedEvent,
  MemoryWarningEvent,
  PersistenceWarningEvent,
  SECustomEvent,
} from "./core/types/events.js";
export type { SEEventBase, SeedEvent, PauseReason } from "./core/types/events.js";

// ---------- 错误 ----------
export {
  SEError,
  CancelledError,
  MaxStepsError,
  ProtocolError,
  PauseSignal,
  isAbortLike,
} from "./core/errors.js";
