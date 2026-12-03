/**
 * createTool：定义工具的唯一入口——像写普通函数一样。
 * 一份 zod 声明同时产出三样东西：
 * 1. 给模型的 JSON Schema（zod v4 原生 z.toJSONSchema，随请求下发约束生成）
 * 2. execute 回调的强类型 args（z.output<S> 精确推断，无需手写断言）
 * 3. 执行前的字段级参数校验——模型生成的参数与工具实际参数不匹配时自动拦截，
 *    错误转成语义化 tool 消息喂回模型（"字段: 原因"列表），引导模型修正后重试
 *    （ToolExecutor 原则二：错误不中断循环）。
 *
 * args 类型直接从 schema 推导（单一事实源）：schema 里没有的字段在 execute 中
 * 访问会编译报错（TS2339），schema 与工具逻辑的字段集合天然对齐。
 *
 * 装饰器风格（@tool + collectTools）：把工具标注到类方法上，方法即工具、类即工具集。
 * 与 createTool 完全同一底层（同一份 Schema/类型/校验语义），只是语法聚拢——适合
 * 工具数量多、想按领域组织成一个类的场景。TS 运行时拿不到参数静态类型（丢失
 * .min()/.describe()/可选性），因此 schema 仍是显式声明；方法 args 用 ToolMethodArgs
 * 从 schema 常量推导，保持单一事实源。方法可返回 string（自动包成 { content }）
 * 或完整 ToolOutput。
 *
 * 全框架仅本文件 import zod（scripts/check-deps.mjs 守卫强制，防止扩散到核心）。
 */
import { z, type ZodType } from "zod";
import { SEError } from "../core/errors.js";
import type { Tool, ToolContext, ToolOutput } from "../core/types/tool.js";

export function createTool<S extends ZodType>(def: {
  name: string;
  description: string;
  /** zod schema：单一事实源——JSON Schema / 类型推断 / 运行时校验全部由它派生 */
  schema: S;
  /** 权限管控（与工具声明内聚）：undefined 放行 / "deny" 静态禁用 / 函数动态决策（approve/deny/modify） */
  permission?: Tool["permission"];
  /** 并行安全性声明（默认 true）：false 时本调用独占执行，不与任何调用并发 */
  parallel?: boolean;
  /** 后台异步：true 时调用立即返回 taskId 引导消息（配套 task_status/task_wait 自动注入） */
  background?: boolean;
  /** args 已通过 schema 校验；类型由 z.output<S> 推断，像写普通函数一样 */
  execute(args: z.output<S>, ctx: ToolContext): Promise<ToolOutput>;
}): Tool<z.output<S>> {
  return {
    name: def.name,
    description: def.description,
    parameters: z.toJSONSchema(def.schema) as Tool["parameters"],
    parallel: def.parallel,
    permission: def.permission,
    background: def.background,
    async execute(rawArgs, ctx) {
      const parsed = def.schema.safeParse(rawArgs);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((i) => `${i.path.length ? i.path.join(".") : "(根对象)"}: ${i.message}`)
          .join("; ");
        // 抛 SEError → ToolExecutor 转为 state:"error" 的 tool 消息，模型据此修正重试
        throw new SEError(`工具 ${def.name} 参数校验失败（请修正参数后重试）: ${detail}`);
      }
      return def.execute(parsed.data as z.output<S>, ctx);
    },
  };
}

// ---------- 装饰器风格：类方法标注 → 工具 ----------

/** @tool 方法注解选项（与 createTool 的声明字段一一对应；schema 缺省 = 无参工具） */
export interface ToolMethodOptions<S extends ZodType> {
  name: string;
  description: string;
  /** zod schema（单一事实源）；缺省视为无参 */
  schema?: S;
  /** 权限管控（同 createTool） */
  permission?: Tool["permission"];
  /** 并行安全性声明（同 createTool，默认 true） */
  parallel?: boolean;
  /** 后台异步（同 createTool） */
  background?: boolean;
}

const toolMethodMeta = new WeakMap<Function, ToolMethodOptions<ZodType>>();

/** 方法 args 的类型标注：从 schema 常量推导（保持单一事实源，方法签名零手写） */
export type ToolMethodArgs<S extends ZodType> = z.output<S>;

/**
 * @tool：把一个类方法标注为工具。schema/类型/校验语义与 createTool 完全一致；
 * 方法第一个参数收强类型 args，第二个参数可选收 ToolContext；可返回 string
 * （自动包成 { content }）或完整 ToolOutput。配合 collectTools 收集成工具数组。
 */
export function tool<S extends ZodType>(options: ToolMethodOptions<S>) {
  return (method: Function, _context: ClassMethodDecoratorContext): void => {
    toolMethodMeta.set(method, options);
  };
}

/**
 * collectTools：收集实例上所有 @tool 标注的方法为工具数组（只扫实例自有原型，
 * 不含继承链）。每个方法经 createTool 收敛——校验/错误语义与函数式定义完全一致。
 */
export function collectTools(instance: object): Tool[] {
  const proto = Object.getPrototypeOf(instance);
  if (!proto) return [];
  const out: Tool[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === "constructor") continue;
    const fn = (proto as Record<string, unknown>)[name];
    if (typeof fn !== "function") continue;
    const meta = toolMethodMeta.get(fn);
    if (!meta) continue;
    const call = fn as (this: object, args: unknown, ctx: ToolContext) => unknown;
    out.push(
      createTool({
        name: meta.name,
        description: meta.description,
        schema: meta.schema ?? z.object({}),
        ...(meta.permission !== undefined ? { permission: meta.permission } : {}),
        ...(meta.parallel !== undefined ? { parallel: meta.parallel } : {}),
        ...(meta.background !== undefined ? { background: meta.background } : {}),
        async execute(args, ctx) {
          const r = await call.call(instance, args, ctx);
          // 方法可偷懒返回 string（自动包成 ToolOutput）
          return typeof r === "string" ? { content: r } : (r as ToolOutput);
        },
      }),
    );
  }
  return out;
}
