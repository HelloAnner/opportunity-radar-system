import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { RadarPaths } from "./paths.js";
import {
  ProvidersConfigSchema,
  ProviderPackagesFileSchema,
  type BlocklistConfig,
  type CompanyAliasesConfig,
  type ProviderPackageSpec,
  type ProvidersConfig,
  type RubricConfig,
} from "./types.js";

function atomicWriteFileSync(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

export class ConfigManager {
  constructor(private readonly paths: RadarPaths) {}

  loadProvidersConfig(): ProvidersConfig {
    if (!fs.existsSync(this.paths.providersConfigFile)) {
      return ProvidersConfigSchema.parse({ providers: {} });
    }
    const raw = fs.readFileSync(this.paths.providersConfigFile, "utf8");
    const parsed = YAML.parse(raw) ?? { providers: {} };
    return ProvidersConfigSchema.parse(parsed);
  }

  saveProvidersConfigRaw(yamlText: string): ProvidersConfig {
    const parsed = YAML.parse(yamlText);
    const validated = ProvidersConfigSchema.parse(parsed);
    atomicWriteFileSync(this.paths.providersConfigFile, yamlText);
    return validated;
  }

  loadProvidersConfigRaw(): string {
    if (!fs.existsSync(this.paths.providersConfigFile)) {
      return YAML.stringify(ProvidersConfigSchema.parse({ providers: {} }));
    }
    return fs.readFileSync(this.paths.providersConfigFile, "utf8");
  }

  loadProviderPackages(): ProviderPackageSpec[] {
    if (!fs.existsSync(this.paths.providerPackagesFile)) return [];
    const raw = fs.readFileSync(this.paths.providerPackagesFile, "utf8");
    const parsed = ProviderPackagesFileSchema.parse(YAML.parse(raw) ?? { packages: [] });
    return parsed.packages;
  }

  saveProviderPackages(packages: ProviderPackageSpec[]): void {
    const validated = ProviderPackagesFileSchema.parse({ packages });
    atomicWriteFileSync(
      this.paths.providerPackagesFile,
      YAML.stringify(validated, { lineWidth: 120 }),
    );
  }

  loadAliases(): CompanyAliasesConfig {
    if (!fs.existsSync(this.paths.aliasesConfigFile)) {
      return { aliases: {} };
    }
    const raw = fs.readFileSync(this.paths.aliasesConfigFile, "utf8");
    const parsed = YAML.parse(raw) as Partial<CompanyAliasesConfig> | null;
    return { aliases: parsed?.aliases ?? {} };
  }

  loadBlocklist(): BlocklistConfig {
    if (!fs.existsSync(this.paths.blocklistConfigFile)) {
      return { muted_companies: [], agency_keywords: [], title_exclude_keywords: [] };
    }
    const raw = fs.readFileSync(this.paths.blocklistConfigFile, "utf8");
    const parsed = YAML.parse(raw) as Partial<BlocklistConfig> | null;
    return {
      muted_companies: parsed?.muted_companies ?? [],
      agency_keywords: parsed?.agency_keywords ?? [],
      title_exclude_keywords: parsed?.title_exclude_keywords ?? [],
    };
  }

  addMutedCompany(companyNorm: string): BlocklistConfig {
    const bl = this.loadBlocklist();
    if (!bl.muted_companies.includes(companyNorm)) {
      bl.muted_companies.push(companyNorm);
      atomicWriteFileSync(this.paths.blocklistConfigFile, YAML.stringify(bl, { lineWidth: 120 }));
    }
    return bl;
  }

  loadBlocklistRaw(): string {
    if (!fs.existsSync(this.paths.blocklistConfigFile)) {
      return YAML.stringify(this.loadBlocklist());
    }
    return fs.readFileSync(this.paths.blocklistConfigFile, "utf8");
  }

  saveBlocklistRaw(yamlText: string): BlocklistConfig {
    const parsed = YAML.parse(yamlText) as Partial<BlocklistConfig>;
    const normalized: BlocklistConfig = {
      muted_companies: Array.isArray(parsed?.muted_companies) ? parsed.muted_companies : [],
      agency_keywords: Array.isArray(parsed?.agency_keywords) ? parsed.agency_keywords : [],
      title_exclude_keywords: Array.isArray(parsed?.title_exclude_keywords)
        ? parsed.title_exclude_keywords
        : [],
    };
    atomicWriteFileSync(this.paths.blocklistConfigFile, yamlText);
    return normalized;
  }

  loadCv(): string {
    if (!fs.existsSync(this.paths.cvFile)) return "";
    return fs.readFileSync(this.paths.cvFile, "utf8");
  }

  saveCv(markdown: string): void {
    atomicWriteFileSync(this.paths.cvFile, markdown);
  }

  loadRubric(): RubricConfig {
    const defaults: RubricConfig = {
      kanban_threshold: 65,
      base_score: 42,
      positive_signals: [],
      negative_signals: [],
      bonuses: {
        cross_source_match: 12,
        fresh_posting_under_7d: 6,
        high_priority_rule: 5,
      },
    };
    if (!fs.existsSync(this.paths.rubricFile)) return defaults;
    const raw = fs.readFileSync(this.paths.rubricFile, "utf8");
    const parsed = YAML.parse(raw) as Partial<RubricConfig> | null;
    return {
      kanban_threshold: parsed?.kanban_threshold ?? defaults.kanban_threshold,
      base_score: parsed?.base_score ?? defaults.base_score,
      positive_signals: parsed?.positive_signals ?? defaults.positive_signals,
      negative_signals: parsed?.negative_signals ?? defaults.negative_signals,
      bonuses: {
        cross_source_match:
          parsed?.bonuses?.cross_source_match ?? defaults.bonuses.cross_source_match,
        fresh_posting_under_7d:
          parsed?.bonuses?.fresh_posting_under_7d ?? defaults.bonuses.fresh_posting_under_7d,
        high_priority_rule:
          parsed?.bonuses?.high_priority_rule ?? defaults.bonuses.high_priority_rule,
      },
    };
  }

  loadRubricRaw(): string {
    if (!fs.existsSync(this.paths.rubricFile)) {
      return YAML.stringify(this.loadRubric());
    }
    return fs.readFileSync(this.paths.rubricFile, "utf8");
  }

  saveRubricRaw(yamlText: string): RubricConfig {
    YAML.parse(yamlText);
    atomicWriteFileSync(this.paths.rubricFile, yamlText);
    return this.loadRubric();
  }
}
