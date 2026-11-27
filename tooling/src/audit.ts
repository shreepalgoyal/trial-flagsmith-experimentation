import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

export type AuditEntry = {
  ts: string;
  actor: "agent" | "human";
  action: string;
  target: string;
  decision: "proposed" | "approved" | "refused" | "applied" | "skipped";
  reason?: string;
  detail?: Record<string, unknown>;
};

/**
 * Append-only decision trail.
 *
 * Every state-changing step writes here before and after it runs, so the
 * demo can show exactly what the agent wanted to do, who said yes, and why
 * a promotion was refused. One JSON object per line keeps it greppable and
 * cheap for an agent to read back.
 */
export class AuditLog {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  write(entry: Omit<AuditEntry, "ts">): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const line: AuditEntry = { ts: new Date().toISOString(), ...entry };
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }

  static forProject(root: string): AuditLog {
    return new AuditLog(path.join(root, "audit.jsonl"));
  }
}

/** Stable fingerprint of a planned change set, so approval binds to content. */
export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}
