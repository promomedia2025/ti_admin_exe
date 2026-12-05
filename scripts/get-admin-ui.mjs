// Copies the admin screens built in ../ti_grand_admin_tauri (npm run build there) into ./admin-ui,
// which local-admin.js serves inside the app. Run before every electron-builder build.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const project = path.resolve(root, process.argv[2] ?? "../ti_grand_admin_tauri");
const target = path.join(root, "admin-ui");

if (!fs.existsSync(path.join(project, "package.json"))) {
  console.error(`No admin project at ${project}`);
  process.exit(1);
}
console.log(`Building the admin screens in ${project}...`);
execSync("npm run build", { cwd: project, stdio: "inherit" });

const dist = path.join(project, "dist");
if (!fs.existsSync(path.join(dist, "index.html"))) {
  console.error(`No build in ${dist}`);
  process.exit(1);
}
fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(dist, target, { recursive: true });
console.log(`Copied ${dist} to ${target}`);

// Where the Tauri app's releases are and the key they are signed with, for move-to-tauri.js.
// Taken from the Tauri project so the two can never disagree.
const tauriConf = JSON.parse(fs.readFileSync(path.join(project, "src-tauri", "tauri.conf.json"), "utf8"));
const handover = {
  manifest: tauriConf.plugins?.updater?.endpoints?.[0] ?? "",
  pubkey: tauriConf.plugins?.updater?.pubkey ?? "",
};
fs.writeFileSync(path.join(target, "handover.json"), JSON.stringify(handover, null, 2));
console.log(
  handover.pubkey
    ? `Move to Tauri: on (releases at ${handover.manifest})`
    : "Move to Tauri: off (the Tauri app has no update key yet: npm run updater:key there)",
);
