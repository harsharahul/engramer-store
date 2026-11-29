import { describe, expect, it, vi } from "vitest";
import { mailCommands } from "./commands";

const acts = () => ({ openProfile: vi.fn(), fetchNow: vi.fn(), stop: vi.fn() });

describe("mailCommands", () => {
  it("offers nothing on a device that cannot read a mailbox", () => {
    for (const connected of [false, true]) {
      expect(mailCommands({ canFetch: false, connected, fetching: false }, acts())).toEqual([]);
    }
  });

  it("offers to connect a mailbox where none is connected, and opens Profile for it", () => {
    const act = acts();
    const commands = mailCommands({ canFetch: true, connected: false, fetching: false }, act);
    expect(commands.map((command) => command.label)).toEqual(["Connect a mailbox"]);
    commands[0]!.run();
    expect(act.openProfile).toHaveBeenCalledTimes(1);
  });

  it("offers Fetch mail now for a connected mailbox, and Stop while a fetch runs", () => {
    const act = acts();
    const idle = mailCommands({ canFetch: true, connected: true, fetching: false }, act);
    expect(idle.map((command) => command.label)).toEqual(["Fetch mail now"]);
    idle[0]!.run();
    expect(act.fetchNow).toHaveBeenCalledTimes(1);
    const fetching = mailCommands({ canFetch: true, connected: true, fetching: true }, act);
    expect(fetching.map((command) => command.label)).toEqual(["Stop fetching mail"]);
    fetching[0]!.run();
    expect(act.stop).toHaveBeenCalledTimes(1);
    // Each command has an id of its own, so the palette can tell them apart.
    expect(new Set([...idle, ...fetching].map((command) => command.id)).size).toBe(2);
  });
});
