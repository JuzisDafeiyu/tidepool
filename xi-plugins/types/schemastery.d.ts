/**
 * `@deepseek-ai/schemastery` 的最小类型声明。
 *
 * 为什么要自己写：dsh 打包时把 `lib/types/` 裁掉了，vendored 依赖里只有运行时代码。
 * 插件只是拿它写 `Config` schema（`z.object({ x: z.number().default(1) })`），
 * 所以这里只声明用到的那几个方法，够类型检查用就行。
 */
declare module '@deepseek-ai/schemastery' {
  interface Schema<T = unknown> {
    /** 给配置项加说明（UI 面板里显示） */
    description(text: string): Schema<T>;
    /** 默认值 */
    default(value: T): Schema<T>;
    /** 必填 */
    required(): Schema<T>;
  }

  interface Schemastery {
    object(shape: Record<string, unknown>): Schema<Record<string, unknown>>;
    string(): Schema<string>;
    number(): Schema<number>;
    boolean(): Schema<boolean>;
    array(item: Schema): Schema<unknown[]>;
    union(items: Schema[]): Schema<unknown>;
    const(value: unknown): Schema<unknown>;
    dict(value: Schema): Schema<Record<string, unknown>>;
    any(): Schema<unknown>;
    intersect(items: Schema[]): Schema<unknown>;
    /** 用 schema 校验数据 */
    is(schema: Schema, data: unknown): boolean;
  }

  const z: Schemastery;
  export default z;
}
