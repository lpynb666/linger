import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

export interface ReminderProposal {
  title: string;
  localDueAt: string;
  timeZone: string;
}

interface ReminderReceipt {
  taskName: string;
  nextRunAt: string;
  status: "scheduled" | "already_scheduled";
}

export async function confirmReminder(): Promise<boolean> {
  process.stderr.write("Schedule the reminder shown above? [y/N] ");
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      return line.trim().toLowerCase() === "y";
    }
    return false;
  } finally {
    input.close();
  }
}

export async function createConfirmedReminder(
  proposal: ReminderProposal,
  confirmed: boolean,
  schedule: (
    value: ReminderProposal,
  ) => Promise<ReminderReceipt> = scheduleWindowsReminder,
): Promise<ReminderReceipt | undefined> {
  if (!confirmed) return undefined;
  return schedule(proposal);
}

export async function scheduleWindowsReminder({
  title,
  localDueAt,
  timeZone,
}: ReminderProposal): Promise<ReminderReceipt> {
  if (process.platform !== "win32") {
    throw new Error("This reminder scheduler requires Windows");
  }
  if (timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
    throw new Error("The local time zone changed. Review the reminder again.");
  }
  const command = JSON.stringify({ title, localDueAt });
  const key = createHash("sha256").update(command).digest("hex");
  const scriptPath = path.join(import.meta.dirname, "schedule-reminder.ps1");
  const scriptLiteral = scriptPath.replaceAll("'", "''");
  const request = Buffer.from(command, "utf8").toString("base64");
  const wrapper = `& '${scriptLiteral}' -Request '${request}' -Key '${key}'`;
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(wrapper, "utf16le").toString("base64"),
    ],
    { timeout: 20_000, windowsHide: true },
  );
  const receipt = JSON.parse(stdout.trim()) as ReminderReceipt;
  if (
    typeof receipt.taskName !== "string" ||
    typeof receipt.nextRunAt !== "string" ||
    (receipt.status !== "scheduled" && receipt.status !== "already_scheduled")
  ) {
    throw new TypeError("Windows Task Scheduler returned an invalid receipt");
  }
  return receipt;
}
