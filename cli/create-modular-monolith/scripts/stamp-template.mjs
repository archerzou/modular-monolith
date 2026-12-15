import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const revision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: new URL("..", import.meta.url), encoding: "utf8"
}).trim();
writeFileSync(new URL("../src/template-revision.txt", import.meta.url), revision + "\n");
