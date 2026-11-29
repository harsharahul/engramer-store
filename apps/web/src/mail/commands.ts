/**
 * The palette's commands for the account's mailbox. A command is offered
 * only where it can work: none on a device that cannot read a mailbox,
 * "connect" only while none is connected, "fetch" only for one that is.
 */

export interface MailCommand {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

export function mailCommands(
  now: { canFetch: boolean; connected: boolean; fetching: boolean },
  act: { openProfile(): void; fetchNow(): void; stop(): void },
): MailCommand[] {
  if (!now.canFetch) {
    return [];
  }
  if (!now.connected) {
    return [
      {
        id: "mail-connect",
        label: "Connect a mailbox",
        hint: "fetch mail into your vault",
        run: () => act.openProfile(),
      },
    ];
  }
  return now.fetching
    ? [{ id: "mail-stop", label: "Stop fetching mail", run: () => act.stop() }]
    : [{ id: "mail-fetch", label: "Fetch mail now", hint: "from the connected mailbox", run: () => act.fetchNow() }];
}
