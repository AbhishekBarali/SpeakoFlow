/**
 * Decides whether a report becomes an issue, which emails the maintainer, or
 * is filed quietly under `held/` in the feedback repository, which does not.
 *
 * The per-minute limits in wrangler.toml are approximate and counted per
 * Cloudflare location, so a slow or spread-out script gets past them. This is
 * one Durable Object with exact counts for the whole day, everywhere.
 *
 * Nothing in a request can prove it came from the app: the source is public
 * and every field can be copied. So no rule here throws a report away. A
 * wrong guess costs the maintainer a look in a folder, not a lost report.
 */
import type { Feedback, SystemInfo } from "./feedback";

/** Issues a day, everyone together. Real feedback is a few a week. */
export const ISSUES_PER_DAY = 12;
/**
 * Of those, how many may arrive without believable app details. Some people
 * untick that box, so they still get through, just not in bulk.
 */
export const UNVERIFIED_ISSUES_PER_DAY = 3;
/** Held files a day. Past this, senders are asked to try again later. */
export const HELD_PER_DAY = 100;

export type Decision =
  /** `last`: a daily limit is now used up, so later reports will be held. */
  | { action: "issue"; last: boolean }
  | { action: "hold"; reason: HoldReason }
  | { action: "refuse" };

export type HoldReason = "looks automated" | "repeat" | "daily limit";

export interface GateRequest {
  digest: string;
  verified: boolean;
  automated: boolean;
}

const VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const ARCH = /^(x86_64|aarch64|x86|arm)$/;
const INSTALL =
  /^(nsis|msi|app|dmg|deb|rpm|appimage|unpackaged)( \(portable\))?$/;

/** Whether the details have the shape `system_info` in the app produces. */
export function looksLikeApp(system: SystemInfo | null): boolean {
  return (
    system !== null &&
    VERSION.test(system.app_version) &&
    ARCH.test(system.arch) &&
    INSTALL.test(system.install)
  );
}

/** Words security scanners use about themselves. */
const SCANNER = /\b(probe|recon|ssrf|pentest|security review)\b/i;

export async function gateRequest(feedback: Feedback): Promise<GateRequest> {
  const verified = looksLikeApp(feedback.system);
  const text = feedback.message.toLowerCase().replace(/\s+/g, " ");
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return {
    digest: Array.from(new Uint8Array(hash), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join(""),
    verified,
    // Someone with real app details may well write "probe" and mean it.
    automated: !verified && SCANNER.test(feedback.message),
  };
}

export interface DayState {
  day: string;
  issues: number;
  unverified: number;
  held: number;
  /** Hashes of the day's messages, never the text. Gone the next day. */
  seen: string[];
}

export const emptyDay = (day: string): DayState => ({
  day,
  issues: 0,
  unverified: 0,
  held: 0,
  seen: [],
});

/** Applies one report to the day's counts. Mutates `state`. */
export function decide(state: DayState, request: GateRequest): Decision {
  const reason: HoldReason | null = request.automated
    ? "looks automated"
    : state.seen.includes(request.digest)
      ? "repeat"
      : state.issues >= ISSUES_PER_DAY ||
          (!request.verified && state.unverified >= UNVERIFIED_ISSUES_PER_DAY)
        ? "daily limit"
        : null;

  if (reason) {
    if (state.held >= HELD_PER_DAY) return { action: "refuse" };
    state.held += 1;
    return { action: "hold", reason };
  }
  state.seen.push(request.digest);
  state.issues += 1;
  if (!request.verified) state.unverified += 1;
  return {
    action: "issue",
    last:
      state.issues === ISSUES_PER_DAY ||
      (!request.verified && state.unverified === UNVERIFIED_ISSUES_PER_DAY),
  };
}

/**
 * Takes back a place GitHub refused to fill, so an outage does not use up the
 * day and the person's retry is not mistaken for a repeat. Mutates `state`.
 */
export function undo(
  state: DayState,
  request: GateRequest,
  action: "issue" | "hold",
): void {
  if (action === "hold") {
    state.held = Math.max(0, state.held - 1);
    return;
  }
  const index = state.seen.indexOf(request.digest);
  if (index === -1) return;
  state.seen.splice(index, 1);
  state.issues -= 1;
  if (!request.verified) state.unverified -= 1;
}

/** A decision and the day it was counted in, which an undo has to name. */
export type Counted = Decision & { day: string };

type GateMessage = GateRequest & {
  day: string;
  /** Set to take back an earlier decision instead of asking for one. */
  undoing?: "issue" | "hold";
};

interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

/**
 * The Durable Object. Requests to it are handled one at a time around storage
 * access, so two reports in the same instant cannot both take the last slot.
 */
export class InboxGate {
  constructor(private readonly state: { storage: Storage }) {}

  async fetch(request: Request): Promise<Response> {
    const { day, undoing, ...report } = (await request.json()) as GateMessage;
    const saved = await this.state.storage.get<DayState>("day");
    if (undoing) {
      // Yesterday's failure has nothing to give back to today.
      if (saved?.day === day) {
        undo(saved, report, undoing);
        await this.state.storage.put("day", saved);
      }
      return Response.json(null);
    }
    // A request delayed past midnight counts towards the newer day, so the
    // day only ever moves forward.
    const today = saved && saved.day >= day ? saved : emptyDay(day);
    const decision = decide(today, report);
    await this.state.storage.put("day", today);
    return Response.json({ ...decision, day: today.day } satisfies Counted);
  }
}

export interface GateNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(url: string, init: RequestInit): Promise<Response>;
  };
}

/** Asks the one shared gate, or takes back what it granted (`undoing`). */
export async function askGate(
  gate: GateNamespace,
  report: GateRequest,
  day: string,
  undoing?: "issue" | "hold",
): Promise<Counted | null> {
  const message: GateMessage = { ...report, day, undoing };
  const response = await gate
    .get(gate.idFromName("all"))
    .fetch("https://gate/", {
      method: "POST",
      body: JSON.stringify(message),
    });
  if (!response.ok) throw new Error(`gate: HTTP ${response.status}`);
  return (await response.json()) as Counted | null;
}
