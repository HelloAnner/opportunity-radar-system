import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const EGO_RESULT_SENTINEL = "__RADAR_EGO_RESULT__:";

export interface EgoBrowserRuntimeInfo {
  available: boolean;
  binary: string;
  version: string;
  error?: string;
}

// Shared single-flight mutex so BOSS, Upwork, and interactive UI actions never collide in Ego Lite.
let egoQueue: Promise<unknown> = Promise.resolve();

export function withEgoLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = egoQueue.then(fn, fn);
  egoQueue = next.catch(() => {});
  return next;
}

export function withExtendedPath(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.HOME ?? ""}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}:/usr/sbin:/sbin`,
  };
}

export async function checkEgoBrowserHealth(binary = "ego-browser"): Promise<EgoBrowserRuntimeInfo> {
  const bin = binary.trim() || "ego-browser";
  try {
    const out = await execFileAsync(bin, ["--version"], {
      timeout: 10_000,
      env: withExtendedPath(),
    });
    const version = (out.stdout || out.stderr || "OK").trim().split(/\r?\n/)[0] ?? "OK";
    return { available: true, binary: bin, version };
  } catch (err) {
    return {
      available: false,
      binary: bin,
      version: "Unavailable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function quitEgoLiteAppIfRequested(quitApp: boolean): Promise<void> {
  if (!quitApp || process.platform !== "darwin") return;
  try {
    await execFileAsync("osascript", ["-e", 'tell application "ego lite" to quit'], {
      timeout: 8_000,
    });
  } catch {
    // App may already be closed; ignore cleanly.
  }
}

export async function runEgoBrowserScript<T>(
  script: string,
  opts: { binary: string; timeoutMs?: number; quitAfter?: boolean },
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return withEgoLock(async () => {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawn(opts.binary, ["nodejs"], {
          env: withExtendedPath(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error(`ego-browser script timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        child.stdout.on("data", (chunk) => {
          out += chunk.toString();
        });
        child.stderr.on("data", (chunk) => {
          err += chunk.toString();
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          const combined = `${out}\n${err}`;
          if (combined.includes(EGO_RESULT_SENTINEL)) {
            resolve(combined);
            return;
          }
          if (code !== 0) {
            reject(new Error(`ego-browser exited ${code}: ${(err || out).trim().slice(0, 400)}`));
            return;
          }
          reject(new Error(`ego-browser did not emit structured result: ${(out || err).trim().slice(0, 300)}`));
        });

        const wrappedScript = `;(async () => {\n${script}\n})().catch((err) => {\n  console.log(${JSON.stringify(EGO_RESULT_SENTINEL)} + JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));\n});\n`;
        child.stdin.write(wrappedScript, "utf8");
        child.stdin.end();
      });

      const lines = stdout.split(/\r?\n/);
      const sentinelLine = [...lines].reverse().find((l) => l.startsWith(EGO_RESULT_SENTINEL));
      if (!sentinelLine) {
        throw new Error(`Missing ${EGO_RESULT_SENTINEL} output from ego-browser`);
      }
      return JSON.parse(sentinelLine.slice(EGO_RESULT_SENTINEL.length)) as T;
    } finally {
      if (opts.quitAfter) {
        await quitEgoLiteAppIfRequested(true);
      }
    }
  });
}

export function egoCommonPreludeJs(
  spaceName: string,
  payload: Record<string, unknown>,
  minDelayMs: number,
  maxDelayMs: number,
): string {
  return `
const INPUT = ${JSON.stringify(payload)};
const SENTINEL = ${JSON.stringify(EGO_RESULT_SENTINEL)};
const SPACE_NAME = ${JSON.stringify(spaceName)};
const randInt = (lo, hi) => lo + Math.floor(Math.random() * (Math.max(lo, hi) - lo + 1));
const humanPause = async (page, lo = ${minDelayMs}, hi = ${maxDelayMs}) => {
  // Multi-band pause: occasional slightly longer "reading" dwell like a real person
  const extra = Math.random() < 0.25 ? randInt(900, 2600) : 0;
  await page.waitForTimeout(randInt(lo, hi) + extra);
};
const gentleScroll = async (page, steps = 3, label = "browse list naturally") => {
  for (let i = 0; i < steps; i++) {
    try {
      const mx = randInt(310, 860);
      const my = randInt(240, 590);
      await page.mouse.move(mx, my, { label });
      await page.waitForTimeout(randInt(220, 650));
      const deltaY = randInt(290, 680);
      await page.mouse.wheel(0, deltaY, { label });
      // ~28% chance of slight upward scroll-back as if re-reading a card
      if (Math.random() < 0.28) {
        await page.waitForTimeout(randInt(650, 1400));
        await page.mouse.wheel(0, -randInt(110, 260), { label: "re-read card slightly" });
      }
    } catch {
      // ignore wheel hiccups on non-scrollable frames
    }
    await page.waitForTimeout(randInt(1300, 3200));
  }
};
const humanType = async (page, text) => {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    await page.keyboard.type(ch);
    const pause = /[，。！？,.!?\\s]/.test(ch) ? randInt(120, 340) : randInt(45, 135);
    await page.waitForTimeout(pause);
  }
};
const openSpace = async () => {
  const spaces = await listTaskSpaces();
  const existing = spaces.find((s) => s.name === SPACE_NAME);
  if (!existing) {
    return createTaskSpace(SPACE_NAME);
  }
  if (existing.ownership === "user") {
    return claimTaskSpace(existing.id);
  }
  if (existing.ownership === "agentDelegatedToUser") {
    return takeOverTaskSpace(existing.id);
  }
  return useTaskSpace(existing.id);
};
const emit = (obj) => console.log(SENTINEL + JSON.stringify(obj));
const ensurePage = async (task) => {
  const pages = await task.pages();
  if (pages.length > 0) return pages[0];
  const tabs = await task.tabs();
  if (tabs.length > 0) return task.adopt(tabs[0].page);
  return task.newPage();
};
`;
}
