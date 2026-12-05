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
