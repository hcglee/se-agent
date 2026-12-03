/**
 * A2A（Agent2Agent）协议适配：se-agent 与开放世界 agent 互操作的标准协议层。
 *
 * 两个方向，组合层实现、零内核改动（与 MCP 接入一致：外围互操作协议用官方 SDK）：
 * - 暴露侧 serveA2a：本地 agent → A2A server（AgentCard 发现 + JSON-RPC/REST 传输）
 * - 消费侧 createA2aAgent：远端 A2A agent → AgentLike 进委派树（基于 foreign-agent 收敛机制）
 */
export {
  serveA2a,
  type A2aServer,
  type A2aSkillDescriptor,
  type ServeA2aOptions,
} from "./a2a-server.js";
export {
  createA2aAgent,
  type A2aAgentOptions,
} from "./a2a-agent.js";
