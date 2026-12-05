/**
 * Todo 中间件（Step7 能力收敛示范——"要加 todo 模式就是加一个中间件"）：
 * - 工具注入：todo_write（登记/完成）/ todo_list（查看）
 * - 清单注入：每次 LLM 调用把当前清单动态渲染进 system（模型每步可见，完成后即时更新）
 * 清单存中间件实例字段（Agent 级，跨 run 存活）；随会话持久化属 state.data 语义，工具层
 * 不可达，进程重启即失——需要持久化时在业务侧自建清单存储后换用自定义中间件。
 */
import type { AgentMiddleware, LLMMiddleware } from "../core/types/middleware.js";
import type { Tool } from "../core/types/tool.js";
import { appendToSystem } from "./inject.js";

export interface TodoItem {
  content: string;
  done: boolean;
}

function renderTodos(todos: TodoItem[]): string {
  if (!todos.length) {
    return "\n\n[待办清单] 当前为空。多步任务先用 todo_write 登记，每完成一项立即把 done 置 true。";
  }
  return `\n\n[待办清单（用 todo_write 维护）]\n${todos
    .map((t, i) => `${i + 1}. [${t.done ? "x" : " "}] ${t.content}`)
    .join("\n")}`;
}

export class TodoMiddleware implements AgentMiddleware {
  readonly name = "todo";
  readonly tools: Tool[];
  private todos: TodoItem[] = [];

  constructor() {
    this.tools = [
      {
        name: "todo_write",
        description: "登记待办项或更新其完成状态：content 相同视为同一项（存在则更新 done，否则新增）",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", description: "待办内容" },
            done: { type: "boolean", description: "是否已完成（默认 false）" },
          },
          required: ["content"],
        },
        execute: async (args: Record<string, unknown>) => {
          const content = String(args.content ?? "").trim();
          if (!content) return "待办内容不能为空";
          const done = Boolean(args.done);
          const existing = this.todos.find((t) => t.content === content);
          if (existing) existing.done = done;
          else this.todos.push({ content, done });
          return `待办已更新（共 ${this.todos.length} 项，${this.todos.filter((t) => !t.done).length} 项未完成）：${content}${done ? " ✅" : ""}`;
        },
      },
      {
        name: "todo_list",
        description: "查看当前待办清单",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          return this.todos.length ? renderTodos(this.todos).trim() : "待办清单为空";
        },
      },
    ];
  }

  onLLMCall: LLMMiddleware = async (scope, next) => {
    scope.request = appendToSystem(scope.request, renderTodos(this.todos));
    await next();
  };
}
