import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Only a public certificate fingerprint is persisted. Private keys stay in Keychain.
export function chooseIdentity(list, saved, requested) {
  const identities = [...list.matchAll(/^\s*\d+\)\s+([\da-f]{40})\s+"([^"]+)"/gim)];
  const choice = requested || saved;
  if (choice === "-") return "-";
  if (choice) {
    const matches = identities.filter(([, id, name]) =>
      id.toLowerCase() === choice.toLowerCase() || name === choice);
    if (matches.length !== 1) throw Error("Pinned signing identity unavailable or ambiguous. Check Xcode or set DEVLAUNCHER_DEV_SIGN_IDENTITY.");
    return matches[0][1];
  }
  const developers = identities.filter(([, , name]) => name.startsWith("Apple Development:"));
  if (developers.length > 1) throw Error("Multiple development certificates. Set DEVLAUNCHER_DEV_SIGN_IDENTITY to the intended fingerprint.");
  return developers[0]?.[1] ?? "-";
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  const saved = existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
  if (saved !== undefined && !/^[a-f0-9]{40}$/i.test(saved)) throw Error("Invalid signing identity file: " + file);
  const list = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  console.log(chooseIdentity(list, saved, process.env.DEVLAUNCHER_DEV_SIGN_IDENTITY));
}
