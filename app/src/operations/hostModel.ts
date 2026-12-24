import { t as tr } from "../i18n";
export interface SshTarget { host: string; user: string; port: number; identityFile: string | null }
export type HostEnvironment = "local" | "test" | "production";
export interface HostProfile { id: string; name: string; environment: HostEnvironment; target: SshTarget }
export interface HostCatalog { schemaVersion: number; revision: number; profiles: HostProfile[] }
export const EMPTY_HOST_CATALOG: HostCatalog = { schemaVersion: 1, revision: 0, profiles: [] };
export const HOST_ENVIRONMENTS = { local: tr("本地", "Local"), test: tr("测试", "Test"), production: tr("生产", "Production") };

export function sameSshTarget(a: SshTarget, b: SshTarget): boolean {
  return a.host.trim() === b.host.trim() && a.user.trim() === b.user.trim()
    && a.port === b.port && (a.identityFile || "") === (b.identityFile || "");
}

export function saveHostProfile(catalog: HostCatalog, profile: HostProfile): HostCatalog {
  const found = catalog.profiles.some((item) => item.id === profile.id);
  return { ...catalog, profiles: found ? catalog.profiles.map((item) => item.id === profile.id ? profile : item) : [...catalog.profiles, profile] };
}
