import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { RadarStore } from "../core/store.js";
import {
  ProviderPackageSpecSchema,
  type ProviderPackageSpec,
} from "../core/types.js";

const execFileAsync = promisify(execFile);

export interface PackageHealthStatus {
  spec: ProviderPackageSpec;
  installed: boolean;
  healthy: boolean;
  version_or_detail: string;
  install_path: string;
  auth_status?: "ready" | "auth_required" | "not_applicable";
  auth_hint?: string;
}

export interface InstallPackageResult {
  id: string;
  ok: boolean;
  logs: string[];
  error?: string;
  health?: PackageHealthStatus;
}

async function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 180_000,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(cmd, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      PATH: `${process.env.HOME ?? ""}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}:/usr/sbin:/sbin`,
    },
  });
  return { stdout: res.stdout.trim(), stderr: res.stderr.trim() };
}

export class ProviderInstaller {
  constructor(private readonly store: RadarStore) {}

  listPackages(): ProviderPackageSpec[] {
    return this.store.config.loadProviderPackages();
  }

  registerPackage(rawSpec: unknown): ProviderPackageSpec {
    const spec = ProviderPackageSpecSchema.parse(rawSpec);
    const existing = this.listPackages().filter((p) => p.id !== spec.id);
    existing.push(spec);
    this.store.config.saveProviderPackages(existing);
    this.store.emitActivity({
      type: "provider_install",
      provider: spec.id,
      message: `Registered open-source provider package "${spec.name}" (${spec.repo_url})`,
    });
    return spec;
  }

  async checkPackageHealth(spec: ProviderPackageSpec): Promise<PackageHealthStatus> {
    const installPath = path.resolve(this.store.paths.rootDir, spec.install_dir);
    const entryPath = spec.entrypoint
      ? path.resolve(this.store.paths.rootDir, spec.entrypoint)
      : undefined;
    const installed =
      fs.existsSync(installPath) && (!entryPath || fs.existsSync(entryPath));

    if (!installed) {
      return {
        spec,
        installed: false,
        healthy: false,
        version_or_detail: "Not installed yet",
        install_path: installPath,
        auth_status: "not_applicable",
      };
    }

    let versionOrDetail = "Installed";
    let healthy = true;
    if (spec.health_cmd && spec.health_cmd.length > 0) {
      const [bin, ...rest] = spec.health_cmd;
      const resolvedBin = bin!.includes("/")
        ? path.resolve(this.store.paths.rootDir, bin!)
        : bin!;
      const resolvedArgs = rest.map((a) =>
        a.startsWith("vendor/") ? path.resolve(this.store.paths.rootDir, a) : a,
      );
      try {
        const out = await runCmd(resolvedBin, resolvedArgs, this.store.paths.rootDir, 20_000);
        versionOrDetail = (out.stdout || out.stderr || "OK").split(/\r?\n/)[0] ?? "OK";
      } catch (err) {
        healthy = false;
        versionOrDetail = err instanceof Error ? err.message : String(err);
      }
    }

    let authStatus: PackageHealthStatus["auth_status"] = "not_applicable";
    let authHint: string | undefined;

    if (spec.provider_type === "boss_ego_lite") {
      authStatus = this.store.isCircuitOpen("boss_ego_lite") ? "auth_required" : "ready";
      if (authStatus === "auth_required") {
        authHint = this.store.getProviderState().circuits["boss_ego_lite"]?.recovery_action;
      }
    }

    return {
      spec,
      installed,
      healthy,
      version_or_detail: versionOrDetail,
      install_path: installPath,
      auth_status: authStatus,
      auth_hint: authHint,
    };
  }

  async checkAllHealth(): Promise<PackageHealthStatus[]> {
    const pkgs = this.listPackages();
    return Promise.all(pkgs.map((p) => this.checkPackageHealth(p)));
  }

  async installPackage(id: string): Promise<InstallPackageResult> {
    const spec = this.listPackages().find((p) => p.id === id);
    if (!spec) {
      return { id, ok: false, logs: [], error: `Unknown provider package: ${id}` };
    }

    const logs: string[] = [];
    const installPath = path.resolve(this.store.paths.rootDir, spec.install_dir);
    fs.mkdirSync(path.dirname(installPath), { recursive: true });

    try {
      // Step 1: Clone or pull repo
      if (!fs.existsSync(path.join(installPath, ".git"))) {
        logs.push(`Cloning ${spec.repo_url} -> ${spec.install_dir}`);
        const out = await runCmd(
          "git",
          ["clone", "--depth", "1", spec.repo_url, installPath],
          this.store.paths.rootDir,
        );
        if (out.stdout) logs.push(out.stdout);
      } else {
        logs.push(`Updating existing git repo in ${spec.install_dir}`);
        const out = await runCmd("git", ["pull", "--ff-only"], installPath);
        if (out.stdout) logs.push(out.stdout);
      }

      // Step 2: Language/runtime installation
      if (spec.install_type === "git_uv_requirements") {
        const venvPath = path.join(installPath, ".venv");
        if (!fs.existsSync(venvPath)) {
          logs.push(`Creating uv virtualenv at ${venvPath}`);
          await runCmd("uv", ["venv", venvPath], this.store.paths.rootDir);
        }
        if (spec.requirements_file) {
          const reqPath = path.join(installPath, spec.requirements_file);
          if (fs.existsSync(reqPath)) {
            logs.push(`Installing Python requirements from ${spec.requirements_file}`);
            await runCmd(
              "uv",
              ["pip", "install", "--python", path.join(venvPath, "bin", "python"), "-r", reqPath],
              this.store.paths.rootDir,
            );
          }
        }
      } else if (spec.install_type === "git_uv_sync") {
        logs.push(`Running uv sync --no-dev in ${spec.install_dir}`);
        await runCmd("uv", ["sync", "--no-dev"], installPath);
      } else if (spec.install_type === "git_npm") {
        logs.push(`Running npm install in ${spec.install_dir}`);
        await runCmd("npm", ["install", "--no-audit", "--no-fund"], installPath);
      }

      // Step 3: Post-install command
      if (spec.post_install_cmd && spec.post_install_cmd.length > 0) {
        const [bin, ...rest] = spec.post_install_cmd;
        const resolvedBin = bin!.includes("/")
          ? path.resolve(this.store.paths.rootDir, bin!)
          : bin!;
        const resolvedArgs = rest.map((a) =>
          a.startsWith("vendor/") ? path.resolve(this.store.paths.rootDir, a) : a,
        );
        const out = await runCmd(resolvedBin, resolvedArgs, this.store.paths.rootDir, 60_000);
        if (out.stdout) logs.push(out.stdout);
      }

      const health = await this.checkPackageHealth(spec);
      this.store.emitActivity({
        type: "provider_install",
        provider: spec.id,
        message: `Installed/updated open-source provider "${spec.name}" (${health.version_or_detail})`,
      });
      return { id: spec.id, ok: true, logs, health };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logs.push(`ERROR: ${msg}`);
      return { id: spec.id, ok: false, logs, error: msg };
    }
  }
}
