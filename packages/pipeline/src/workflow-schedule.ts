import type { WorkflowSchedule } from "@pifv/shared";

export const WORKFLOW_DAY_MS = 86_400_000;

export function latestWorkflowSlot(schedule: WorkflowSchedule, now: number): number {
  if (schedule.frequency === "interval") {
    const duration = schedule.minutes * 60_000;
    return Math.floor(now / duration) * duration;
  }
  const clock = Date.parse(`2000-01-01T${schedule.at}:00Z`) - Date.UTC(2000, 0, 1);
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  if (schedule.frequency === "weekly") {
    const daysAgo = (date.getUTCDay() - schedule.day + 7) % 7;
    const candidate = Date.UTC(year, month, date.getUTCDate() - daysAgo) + clock;
    return candidate <= now ? candidate : candidate - 7 * WORKFLOW_DAY_MS;
  }
  const candidate = Date.UTC(year, month, schedule.day) + clock;
  return candidate <= now ? candidate : Date.UTC(year, month - 1, schedule.day) + clock;
}
