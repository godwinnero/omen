import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CommandResult {
  output: string;
  exitCode: number | null;
}

export function runCommand(command: string, args: string[], input?: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      shell: false,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.on("error", (error) => resolve({ output: `${output}${error.message}`, exitCode: 2 }));
    child.on("close", (exitCode) => resolve({ output, exitCode }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

const localOmen = fileURLToPath(new URL("../../omen", import.meta.url));
const omenExecutable = () => process.env.OMEN_BIN || (existsSync(localOmen) ? localOmen : "omen");

export const runOmen = (args: string[], input?: string) =>
  runCommand(omenExecutable(), args, input);

export function runOmenConfirmed(args: string[], matches: (promptOutput: string) => boolean): Promise<CommandResult & { confirmationMatched: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(omenExecutable(), args, {
      shell: false,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let checked = false;
    let confirmationMatched = false;
    const collect = (chunk: string) => {
      output += chunk;
      const prompt = "apply these changes? (yes/no)";
      if (!checked && output.includes(prompt)) {
        checked = true;
        const beforePrompt = output.slice(0, output.indexOf(prompt)).trimEnd();
        confirmationMatched = matches(beforePrompt);
        child.stdin.end(confirmationMatched ? "yes\n" : "no\n");
      }
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    child.on("error", (error) => resolve({ output: `${output}${error.message}`, exitCode: 2, confirmationMatched: false }));
    child.on("close", (exitCode) => resolve({ output, exitCode, confirmationMatched }));
    // Keep stdin open until Omen either reaches its confirmation prompt or exits cleanly.
  });
}
