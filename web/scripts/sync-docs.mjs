// Copies the two policy documents from the repository root into web/content, so the build
// works whether or not the folders above web/ are available (a host that builds web/ alone).
// The copies are verbatim: the pages show the documents as written.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const out = path.resolve(here, "..", "content");
fs.mkdirSync(out, { recursive: true });

for (const name of ["PERMISSIONS.md", "DISPUTE-POLICY.md"]) {
  const src = path.join(root, name);
  const dest = path.join(out, name);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, dest);
  } else if (!fs.existsSync(dest)) {
    throw new Error(`${name} is missing from the repository root and from web/content`);
  }
}
