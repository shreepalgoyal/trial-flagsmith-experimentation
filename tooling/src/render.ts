/** Terminal rendering. The demo video is mostly this file, so it is worth the care. */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  magenta: wrap("35"),
  cyan: wrap("36"),
  grey: wrap("90"),
  inverse: wrap("7"),
};

export function visibleLength(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

export function pad(s: string, width: number): string {
  return s + " ".repeat(Math.max(0, width - visibleLength(s)));
}

export function header(title: string, subtitle?: string): void {
  console.log();
  console.log(`  ${c.bold(title)}${subtitle ? `  ${c.dim(subtitle)}` : ""}`);
  console.log(`  ${c.grey("─".repeat(Math.max(28, visibleLength(title) + 2)))}`);
}

export function box(lines: string[], opts: { title?: string } = {}): void {
  const inner = Math.max(...lines.map(visibleLength), 0);
  const titleWidth = opts.title ? visibleLength(opts.title) + 2 : 0;
  const width = Math.max(inner + 2, titleWidth + 1);
  console.log(`  ${c.grey("╭" + "─".repeat(width + 2) + "╮")}`);
  if (opts.title) {
    console.log(
      `  ${c.grey("│")} ${c.bold(opts.title)} ${c.grey("─".repeat(Math.max(0, width - titleWidth)))} ${c.grey("│")}`,
    );
  }
  for (const line of lines) {
    console.log(`  ${c.grey("│")} ${pad(line, width)} ${c.grey("│")}`);
  }
  console.log(`  ${c.grey("╰" + "─".repeat(width + 2) + "╯")}`);
}

const SIGN = {
  create: { glyph: "+", color: c.green },
  update: { glyph: "~", color: c.yellow },
  delete: { glyph: "-", color: c.red },
  none: { glyph: "=", color: c.grey },
} as const;

export function changeLine(
  kind: keyof typeof SIGN,
  resource: string,
  name: string,
  detail?: string,
): void {
  const sign = SIGN[kind];
  const tag = kind === "none" ? "unchanged" : kind;
  console.log(
    `  ${sign.color(sign.glyph)} ${pad(resource, 11)} ${c.bold(pad(name, 28))} ${c.dim(tag)}${detail ? `  ${c.dim(detail)}` : ""}`,
  );
}

export function findings(list: { level: "error" | "warn"; where: string; message: string; hint?: string }[]): void {
  if (list.length === 0) {
    console.log(`  ${c.green("✓")} protocol is valid`);
    return;
  }
  for (const finding of list) {
    const glyph = finding.level === "error" ? c.red("✖") : c.yellow("▲");
    console.log(`  ${glyph} ${c.bold(finding.where)}  ${finding.message}`);
    if (finding.hint) console.log(`      ${c.dim(finding.hint)}`);
  }
}

export function summary(parts: { errors: number; warnings: number }): void {
  const bits: string[] = [];
  if (parts.errors) bits.push(c.red(`${parts.errors} error${parts.errors === 1 ? "" : "s"}`));
  if (parts.warnings) bits.push(c.yellow(`${parts.warnings} warning${parts.warnings === 1 ? "" : "s"}`));
  if (bits.length === 0) bits.push(c.green("clean"));
  console.log(`\n  ${bits.join(c.dim(" · "))}\n`);
}

export function table(
  rows: string[][],
  headers: string[],
  align: ("left" | "right")[] = [],
): void {
  const widths = headers.map((h, i) =>
    Math.max(visibleLength(h), ...rows.map((r) => visibleLength(r[i] ?? ""))),
  );
  const line = (cells: string[], color = (s: string) => s) =>
    "  " +
    cells
      .map((cell, i) => {
        const text = pad(cell ?? "", widths[i]);
        return align[i] === "right" ? " ".repeat(widths[i] - visibleLength(cell ?? "")) + color(cell ?? "") : color(text);
      })
      .join("  ");
  console.log(line(headers.map((h) => c.dim(h))));
  console.log("  " + c.grey(widths.map((w) => "─".repeat(w)).join("  ")));
  for (const row of rows) console.log(line(row));
}

export function pct(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(digits)}%`;
}

export function num(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return value.toLocaleString("en-US");
}

export function badge(status: string): string {
  switch (status) {
    case "running":
      return c.green("● running");
    case "created":
      return c.blue("○ created");
    case "paused":
      return c.yellow("◐ paused");
    case "completed":
      return c.grey("◼ completed");
    default:
      return c.dim(status);
  }
}
