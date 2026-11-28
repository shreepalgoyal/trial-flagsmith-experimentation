import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import * as ui from "./render.ts";

export type ApprovalOptions = {
  /** Non-interactive approval, e.g. `--yes` in CI. */
  yes: boolean;
  /** Skip the prompt because stdin is not a terminal. */
  nonInteractive: boolean;
  /** What the terminal asks. Defaults to "Apply these changes?". */
  prompt?: string;
};

/**
 * Show a plan and require an explicit yes.
 *
 * Returns false when the operator declines, and throws when approval is
 * required but unavailable — an unattended agent must never assume consent.
 */
export async function confirm(
  question: string,
  options: ApprovalOptions,
): Promise<boolean> {
  if (options.yes) {
    console.log(`  ${ui.c.green("✓")} approved via --yes`);
    return true;
  }

  if (options.nonInteractive) {
    throw new Error(
      `approval required for: ${question}\n  no TTY and no --yes flag; refusing to proceed`,
    );
  }

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(
      `  ${ui.c.bold(options.prompt ?? "Apply these changes?")} ${ui.c.dim("[y/N]")} `,
    );
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function isInteractive(): boolean {
  return Boolean(stdin.isTTY);
}
