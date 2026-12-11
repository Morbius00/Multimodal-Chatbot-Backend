import type { Tool } from '../types';

export const datetimeTool: Tool = {
  name: 'get_datetime',
  description:
    "Get the current date and time (optionally in a specific IANA timezone, e.g. 'Asia/Kolkata'). " +
    "Use when the answer depends on 'today', 'now', deadlines, ages, or time differences.",
  parameters: {
    type: 'object',
    properties: {
      timezone: { type: 'string', description: "IANA timezone name. Defaults to UTC." },
    },
  },
  label: () => 'Checking the time',
  async run(args) {
    const requested = typeof args.timezone === 'string' && args.timezone ? args.timezone : 'UTC';
    let timeZone = requested;
    let note: string | undefined;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
      note = `Unknown timezone "${requested}", showing UTC.`;
      timeZone = 'UTC';
    }
    const now = new Date();
    const human = new Intl.DateTimeFormat('en-US', {
      timeZone,
      dateStyle: 'full',
      timeStyle: 'long',
    }).format(now);
    return { output: { timezone: timeZone, local: human, iso_utc: now.toISOString(), ...(note ? { note } : {}) } };
  },
};
