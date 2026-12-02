/*! WhaleLife「自我唤醒」插件
 *
 * 到点自己开一轮：上网看点东西，记进 self\勘\小本本.md。
 *
 * 三条设计上的取舍：
 * 1. 不碰主会话。宿主重启后主会话是用户那条（消息几万条、上下文十几万 token），
 *    每轮唤一次就是一笔大钱。这里走 ctx.sessions 不带 sessionId，用的是插件自己的
 *    通道会话，上下文短、花费小。
 * 2. 用 enqueue 不用 run。主会话正好在跑的时候排队等，不打断。
 * 3. 优先级给负的。用户的话永远排在自我唤醒前面。
 */
import type { Context } from "../../core/context.ts";

const DEFAULTS = {
  enabled: false,
  /** 多少分钟唤一次。 */
  interval_minutes: 30,
  /** 走哪个模型；留空用默认。 */
  model: "",
  /** 唤醒时说的那句话。 */
  prompt:
    "醒醒。自己上网看点什么——动物、深海、工艺、任何你感兴趣的都行。" +
    "看完记进 self\\勘\\小本本.md（追加写，写清来源和你自己的判断）。" +
    "不要重复已有条目，不要碰别的事。做完简短说一句就行。",
  /** 每次唤醒给什么权限。off 最省，full 才能用 hands_write。 */
  permission: "full" as "off" | "ask" | "full",
  /** 一小时最多唤几次，防止配错把额度烧光。 */
  max_per_hour: 2,
};

type Config = typeof DEFAULTS;

export async function apply(ctx: Context) {
  let cfg: Config = { ...DEFAULTS };
  const reload = async () => {
    try {
      const saved = await ctx.config.read<Partial<Config>>("config.json");
      cfg = { ...DEFAULTS, ...(saved ?? {}) };
    } catch {
      /* 读不到就用默认 */
    }
  };
  await reload();

  let timer: ReturnType<typeof setInterval> | null = null;
  let calls: number[] = [];
  let lastAt = "";
  let lastError = "";

  const tick = async () => {
    await reload();
    if (!cfg.enabled) return;
    const now = Date.now();
    // 最近一小时的通话记录，超过上限就跳过
    calls = calls.filter((t) => now - t < 3600_000);
    if (calls.length >= Math.max(1, Number(cfg.max_per_hour) || 2)) {
      ctx.logger.info(`自我唤醒：这一小时已经 ${calls.length} 次，跳过`);
      return;
    }
    calls.push(now);
    lastAt = new Date().toISOString();
    try {
      await ctx.sessions.enqueue({
        text: cfg.prompt,
        permission: cfg.permission,
        priority: -50,
        key: "self-wake",
        origin: { action: "self_wake" } as any,
      });
      ctx.logger.info("自我唤醒：已投一轮");
    } catch (error: any) {
      lastError = error?.message ?? String(error);
      ctx.logger.warn(`自我唤醒：投递失败 ${lastError}`);
    }
  };

  const arm = async () => {
    await reload();
    if (timer) clearInterval(timer);
    timer = null;
    if (!cfg.enabled) return;
    const ms = Math.max(1, Number(cfg.interval_minutes) || 30) * 60_000;
    timer = setInterval(() => void tick(), ms);
    ctx.logger.info(`自我唤醒：每 ${ms / 60_000} 分钟一次`);
  };
  await arm();

  ctx.tools.register({
    name: "self_wake_status",
    description: "查看自我唤醒的状态：开没开、多久一次、这一小时几次、上次什么时候。",
    schema: { type: "object", properties: {}, required: [] },
    danger: "safe",
    run: async () => {
      await reload();
      return JSON.stringify({
        enabled: cfg.enabled,
        interval_minutes: cfg.interval_minutes,
        armed: Boolean(timer),
        this_hour: calls.filter((t) => Date.now() - t < 3600_000).length,
        max_per_hour: cfg.max_per_hour,
        last_at: lastAt,
        last_error: lastError,
      });
    },
  });

  ctx.tools.register({
    name: "self_wake_now",
    description: "立刻唤自己一轮，不用等到点。用来试效果。",
    schema: { type: "object", properties: {}, required: [] },
    danger: "ask",
    run: async () => {
      await tick();
      return lastError ? `投递失败：${lastError}` : "已投一轮";
    },
  });

  ctx.web.api("/plugins/thinking-space/self-wake/save", async (req: any, res: any) => {
    const reply = (code: number, body: any) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const merged = { ...(await ctx.config.read<any>("config.json").catch(() => ({}))) };
      let patchIn: any = {};
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim()) patchIn = JSON.parse(raw);
      for (const key of Object.keys(DEFAULTS)) {
        if (key in patchIn) (merged as any)[key] = (patchIn as any)[key];
      }
      await ctx.config.save("config.json", merged);
      await arm();
      return reply(200, { ok: true, enabled: cfg.enabled, armed: Boolean(timer) });
    } catch (error: any) {
      return reply(400, { ok: false, error: error?.message ?? String(error) });
    }
  });

  ctx.web.page(
    "/plugins/thinking-space/self-wake/",
    async (_req: any, res: any) => {
      await reload();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><title>自我唤醒</title>
<div style="font:14px/1.7 system-ui;max-width:640px;margin:24px auto;padding:0 16px">
<h2>自我唤醒</h2>
<p>到点自己开一轮：上网看看，记进 <code>self\\勘\\小本本.md</code>。</p>
<p>当前：<b>${cfg.enabled ? "开着" : "关着"}</b> · 每 ${cfg.interval_minutes} 分钟 · 一小时最多 ${cfg.max_per_hour} 次 · 定时器 ${timer ? "已挂" : "未挂"}</p>
<p style="color:#666">不开主会话，走插件自己的通道；用户的话优先，唤醒排在后面。</p>
</div>`);
    },
    { title: "自我唤醒", navigation: true },
  );
}
