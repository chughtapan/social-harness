/** @file Clear stale modules and the build stamp so TypeScript rebuilds after a source deletion. */
import { rmSync } from "node:fs";
import { resolve } from "node:path";

rmSync(resolve("dist"), { force: true, recursive: true, maxRetries: 3 });
