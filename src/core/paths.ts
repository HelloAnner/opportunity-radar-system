import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Stage } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface RadarPaths {
  rootDir: string;
  dataDir: string;
  configDir: string;
  profileDir: string;
  vendorDir: string;
  webDistDir: string;
  stages: Record<Stage, string>;
  deadletterDir: string;
  indexDir: string;
  csvInputDir: string;
  companiesDir: string;
  poolDir: string;
  providersDataDir: string;
  fingerprintsFile: string;
  sightingsFile: string;
  rejectRulesFile: string;
  providerStateFile: string;
  urlSnapshotsFile: string;
  activityFile: string;
  providersConfigFile: string;
  providerPackagesFile: string;
  aliasesConfigFile: string;
  blocklistConfigFile: string;
  cvFile: string;
  rubricFile: string;
}

export function resolveRadarPaths(opts?: {
  rootDir?: string;
  dataDir?: string;
}): RadarPaths {
  const rootDir = path.resolve(
    opts?.rootDir ?? process.env.RADAR_ROOT_DIR ?? path.resolve(__dirname, "..", ".."),
  );
  const dataDir = path.resolve(
    opts?.dataDir ?? process.env.RADAR_DATA_DIR ?? path.join(rootDir, "data"),
  );
  const configDir = path.join(rootDir, "config");
  const profileDir = path.join(rootDir, "profile");
  const vendorDir = path.join(rootDir, "vendor");
  const webDistDir = path.join(rootDir, "web", "dist");
  const indexDir = path.join(dataDir, "index");

  return {
    rootDir,
    dataDir,
    configDir,
    profileDir,
    vendorDir,
    webDistDir,
    stages: {
      "01_queue": path.join(dataDir, "01_queue"),
      "02_kanban": path.join(dataDir, "02_kanban"),
      "03_pool": path.join(dataDir, "03_pool"),
      "04_dossiers": path.join(dataDir, "04_dossiers"),
      "99_archive": path.join(dataDir, "99_archive"),
    },
    deadletterDir: path.join(dataDir, "99_deadletter"),
    indexDir,
    csvInputDir: path.join(dataDir, "inputs", "csv"),
    companiesDir: path.join(dataDir, "companies"),
    poolDir: path.join(dataDir, "pool"),
    providersDataDir: path.join(dataDir, "providers"),
    fingerprintsFile: path.join(indexDir, "fingerprints.jsonl"),
    sightingsFile: path.join(indexDir, "sightings.json"),
    rejectRulesFile: path.join(indexDir, "reject_rules.json"),
    providerStateFile: path.join(indexDir, "provider_state.json"),
    urlSnapshotsFile: path.join(indexDir, "url_snapshots.json"),
    activityFile: path.join(indexDir, "activity.jsonl"),
    providersConfigFile: path.join(configDir, "providers.yml"),
    providerPackagesFile: path.join(configDir, "provider_packages.yml"),
    aliasesConfigFile: path.join(configDir, "company_aliases.yml"),
    blocklistConfigFile: path.join(configDir, "blocklist.yml"),
    cvFile: path.join(profileDir, "cv.md"),
    rubricFile: path.join(profileDir, "rubric.yml"),
  };
}
