/**
 * Which session does an adopted terminal run? (pure, unit-testable)
 *
 * Bug this replaces (2.1.1): for `claude --resume <name>` / `--name` / `--continue` the adopt took the most
 * recently modified session file of the folder — with several claudes in one folder all got the SAME id and
 * overwrote each other's Live entry.
 */
import type { LaunchInfo } from "./process-inspector";

export interface AdoptCandidate {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly label: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export type AdoptChoice =
  /** Unambiguous */
  | { readonly kind: "auto"; readonly sessionId: string; readonly reason: string }
  /** The exact session is already attached to another open terminal → refuse */
  | { readonly kind: "taken"; readonly sessionId: string; readonly takenBy: string }
  /** Let the user choose; taken candidates are flagged and cannot be chosen */
  | { readonly kind: "ask"; readonly reason: string; readonly candidates: readonly (AdoptCandidate & { readonly takenBy?: string })[] }
  /** Nothing found */
  | { readonly kind: "none" };

export interface AdoptInputs {
  /** From /proc (Linux); undefined when the process could not be inspected */
  readonly launch: LaunchInfo | undefined;
  /** Session ids whose name equals the launch name (findSessionsByName), newest first */
  readonly byName: readonly string[];
  /** Session files of the claude's folder (or history candidates), newest first */
  readonly candidates: readonly AdoptCandidate[];
  /** sessionId → name of ANOTHER open terminal it is attached to */
  readonly takenBy: ReadonlyMap<string, string>;
}

export function chooseAdoptSession(input: AdoptInputs): AdoptChoice {
  const { launch, takenBy } = input;
  const flag = (c: AdoptCandidate): AdoptCandidate & { takenBy?: string } =>
    takenBy.has(c.sessionId) ? { ...c, takenBy: takenBy.get(c.sessionId) } : c;

  if (launch?.kind === "id") {
    const owner = takenBy.get(launch.sessionId);
    return owner
      ? { kind: "taken", sessionId: launch.sessionId, takenBy: owner }
      : { kind: "auto", sessionId: launch.sessionId, reason: "session id in the command line" };
  }

  if (launch?.kind === "name") {
    const free = input.byName.filter((id) => !takenBy.has(id));
    if (free.length === 1) return { kind: "auto", sessionId: free[0], reason: `session named "${launch.name}"` };
    if (free.length > 1) {
      const pool = input.candidates.filter((c) => free.includes(c.sessionId));
      return { kind: "ask", reason: `several sessions are named "${launch.name}"`, candidates: pool.map(flag) };
    }
    if (input.byName.length > 0) {
      return { kind: "taken", sessionId: input.byName[0], takenBy: takenBy.get(input.byName[0]) ?? "?" };
    }
    // name not found in the session files → fall through and ask
  }

  const free = input.candidates.filter((c) => !takenBy.has(c.sessionId));
  if (free.length === 0) {
    return input.candidates.length > 0
      ? { kind: "ask", reason: "every session of this folder is already attached to a terminal", candidates: input.candidates.map(flag) }
      : { kind: "none" };
  }
  if (free.length === 1 && input.candidates.length === 1) {
    return { kind: "auto", sessionId: free[0].sessionId, reason: "the only session of this folder" };
  }
  if (free.length === 1) {
    return { kind: "auto", sessionId: free[0].sessionId, reason: "the only session of this folder not attached to another terminal" };
  }
  const why = launch?.kind === "name" ? `no session named "${launch.name}" found` : "several sessions in this folder";
  return { kind: "ask", reason: why, candidates: input.candidates.map(flag) };
}
