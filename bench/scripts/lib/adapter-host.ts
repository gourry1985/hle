/**
 * 适配器宿主：把被测系统适配器拉起成子进程，按行收发 JSON。
 *
 * 协议见 docs/HLE/benchmarks/评测装置设计-20261227.md §3。
 * 一次只允许一个请求在途，保证请求与响应按序配对；stdout 里非 JSON 的行（日志）直接跳过。
 *
 * 适配器可以是任何语言写的可执行程序，host 只依赖 Node 内置模块。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

export interface AdapterManifest {
  /** 适配器名，写进产物 `system` 字段 */
  name: string;
  /** 启动命令，如 ["node", "index.mjs"]，相对路径以适配器目录为基准 */
  cmd: string[];
  /** 是否自带回答能力；为 false 时只能走统一回答模型 */
  answer?: boolean;
  /** 传给适配器 init 的配置 */
  config?: Record<string, unknown>;
}

export interface RetrieveResult {
  /** 检索产出原文，原样交给下游，不加工 */
  material: string;
  /** 材料条数 */
  items: number;
  /** 适配器自定义的附加信息（置信标注、取代标记等） */
  meta?: Record<string, unknown>;
}

export class AdapterError extends Error {}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class AdapterHost {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  private pending: Pending | null = null;
  private stderr = '';
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly manifest: AdapterManifest,
    private readonly baseDir: string,
    private readonly timeoutMs = 120_000,
  ) {}

  async start(): Promise<void> {
    if (this.child) return;
    const [bin, ...args] = this.manifest.cmd;
    if (!bin) throw new AdapterError(`适配器 ${this.manifest.name} 的 cmd 为空`);

    const child = spawn(bin, args, { cwd: this.baseDir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;

    child.stderr.on('data', (buf: Buffer) => {
      this.stderr += buf.toString('utf8');
    });

    this.rl = createInterface({ input: child.stdout });
    this.rl.on('line', (line) => this.onLine(line));

    child.on('exit', (code) => {
      const p = this.pending;
      if (!p) return;
      this.pending = null;
      clearTimeout(p.timer);
      p.reject(new AdapterError(`适配器 ${this.manifest.name} 退出 code=${code}；stderr 尾部：${this.stderr.slice(-400)}`));
    });

    await this.request({ cmd: 'init', config: this.manifest.config ?? {} });
  }

  private onLine(line: string): void {
    const p = this.pending;
    if (!p) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 适配器可能往 stdout 打日志，非 JSON 行忽略
      return;
    }
    this.pending = null;
    clearTimeout(p.timer);
    const head = parsed as { ok?: boolean; error?: string };
    if (head.ok === false) p.reject(new AdapterError(head.error ?? '适配器返回 ok:false'));
    else p.resolve(parsed);
  }

  request<T>(payload: Record<string, unknown>): Promise<T> {
    const task = this.chain.catch(() => undefined).then(
      () =>
        new Promise<T>((resolve, reject) => {
          const child = this.child;
          if (!child) {
            reject(new AdapterError('适配器尚未启动'));
            return;
          }
          const timer = setTimeout(() => {
            this.pending = null;
            reject(new AdapterError(`适配器超时 ${this.timeoutMs}ms：${String(payload.cmd)}`));
          }, this.timeoutMs);
          this.pending = { resolve: resolve as (v: unknown) => void, reject, timer };
          child.stdin.write(`${JSON.stringify(payload)}\n`);
        }),
    );
    this.chain = task.catch(() => undefined);
    return task;
  }

  /** 逐轮回放一段对话，完成记忆写入。 */
  async write(did: string, turns: unknown[]): Promise<number> {
    const res = await this.request<{ written?: number }>({ cmd: 'write', did, turns });
    return res.written ?? turns.length;
  }

  /** 对一道题取该系统的记忆产出。 */
  async retrieve(did: string, qid: string, question: string): Promise<RetrieveResult> {
    const res = await this.request<{ material?: string; items?: number; meta?: Record<string, unknown> }>({
      cmd: 'retrieve',
      did,
      qid,
      question,
    });
    return { material: res.material ?? '', items: res.items ?? 0, meta: res.meta };
  }

  /** 系统自带回答能力时才可用。 */
  async answer(did: string, qid: string, question: string, material: string): Promise<string> {
    const res = await this.request<{ answer?: string }>({ cmd: 'answer', did, qid, question, material });
    return res.answer ?? '';
  }

  /** 清空记忆，准备下一段。 */
  async reset(): Promise<void> {
    await this.request({ cmd: 'reset' });
  }

  async close(): Promise<void> {
    if (!this.child) return;
    try {
      await this.request({ cmd: 'close' });
    } catch {
      // 适配器可能在收到 close 时已退出
    }
    this.rl?.close();
    this.child?.kill();
    this.child = null;
    this.rl = null;
  }
}
