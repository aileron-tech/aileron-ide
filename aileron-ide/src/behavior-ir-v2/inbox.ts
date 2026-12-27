// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

// One ordered writer per aggregate. Revision is the host's monotonic input
// cursor. Command IDs and observation revisions are different sequences.
interface Entry<C> {
  readonly id: number;
  readonly command: C;
}
export interface Inbox<C> {
  readonly revision: number;
  readonly received: number;
  readonly pending: readonly Entry<C>[];
}
export function initialInbox<C>(revision = 0): Inbox<C> {
  return { revision, received: 0, pending: [] };
}
export function enqueue<C>(inbox: Inbox<C>, id: number, command: C): Inbox<C> {
  if (!Number.isSafeInteger(id) || id <= inbox.received) return inbox;
  return { ...inbox, received: id, pending: [...inbox.pending, { id, command }] };
}
type Decision<S> =
  | { readonly kind: "apply"; readonly value: S }
  | { readonly kind: "defer" }
  | { readonly kind: "reject"; readonly reason: string };
export function consume<C, S>(
  inbox: Inbox<C>,
  revision: number,
  initial: S,
  decide: (state: S, command: C, id: number) => Decision<S>,
) {
  let value = initial;
  const applied: number[] = [],
    rejected: { id: number; reason: string }[] = [],
    pending: Entry<C>[] = [];
  if (!Number.isFinite(revision) || revision <= inbox.revision) return { inbox, value, applied, rejected };
  for (const entry of inbox.pending) {
    const decision = decide(value, entry.command, entry.id);
    switch (decision.kind) {
      case "defer":
        pending.push(entry);
        break;
      case "reject":
        rejected.push({ id: entry.id, reason: decision.reason });
        break;
      case "apply":
        value = decision.value;
        applied.push(entry.id);
        break;
    }
  }
  return { value, applied, rejected, inbox: { revision, received: inbox.received, pending } };
}
