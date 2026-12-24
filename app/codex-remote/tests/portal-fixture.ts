import { vi } from "vitest";

// Simulate the runtime script supplied by a separately hosted test portal.
const origin = "https://remote.example.org";
vi.stubGlobal("location", new URL(origin));
vi.stubGlobal("devLauncherServer", { origin, publicIP: "203.0.113.7", turnHost: "turn.example.org" });
