// Starts all services with prefixed logs: bank-mock, merchant, guard. Ctrl+C stops all.
// The agent (Claude B) is started separately.

import { spawn } from "node:child_process";

const services = [
  { name: "bank", file: "services/bank-mock/server.ts", color: 35 },
  { name: "merchant", file: "services/merchant/server.ts", color: 36 },
  { name: "guard", file: "services/guard/server.ts", color: 33 },
];

const children = services.map(({ name, file, color }) => {
  const child = spawn(process.execPath, ["--import", "tsx", file], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) =>
    stream.on("data", (d: Buffer) => d.toString().split("\n").filter(Boolean).forEach((l) => out.write(prefix + l + "\n")));
  pipe(child.stdout!, process.stdout);
  pipe(child.stderr!, process.stderr);
  child.on("exit", (code) => console.log(`${prefix}exited with ${code}`));
  return child;
});

const stop = () => {
  children.forEach((c) => c.kill());
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
