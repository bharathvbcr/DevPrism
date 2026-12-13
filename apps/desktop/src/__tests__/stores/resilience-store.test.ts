import { beforeEach, describe, expect, it } from "vitest";
import {
  buildDiagnosticReport,
  DEFAULT_CRASH_LOOP_WINDOW_MS,
  MAX_STORED_INCIDENTS,
  useResilienceStore,
} from "@/stores/resilience-store";

describe("useResilienceStore", () => {
  beforeEach(() => {
    useResilienceStore.getState().reset();
  });

  it("records incidents per surface ID with crash count and timestamp", () => {
    const err = new Error("Editor render failed");
    const incident = useResilienceStore
      .getState()
      .recordCrash("editor", err, { now: 1000 });

    expect(incident.surfaceId).toBe("editor");
    expect(incident.message).toBe("Editor render failed");
    expect(incident.crashCountInWindow).toBe(1);
    expect(incident.crashLoopDetected).toBe(false);
    expect(incident.resolved).toBe(false);

    const surface = useResilienceStore.getState().surfaces.editor;
    expect(surface?.crashCount).toBe(1);
    expect(surface?.lastCrashAt).toBe(1000);
    expect(surface?.inCrashLoop).toBe(false);
    expect(surface?.activeIncident?.id).toBe(incident.id);
  });

  it("detects a crash loop when the same surface crashes twice within 30 seconds", () => {
    const base = 10_000;
    const first = useResilienceStore
      .getState()
      .recordCrash("pdf-viewer", new Error("MuPDF panic 1"), { now: base });
    expect(first.crashLoopDetected).toBe(false);
    expect(
      useResilienceStore.getState().surfaces["pdf-viewer"]?.inCrashLoop,
    ).toBe(false);

    const second = useResilienceStore
      .getState()
      .recordCrash("pdf-viewer", new Error("MuPDF panic 2"), {
        now: base + DEFAULT_CRASH_LOOP_WINDOW_MS - 1000,
      });
    expect(second.crashLoopDetected).toBe(true);
    expect(second.crashCountInWindow).toBe(2);
    expect(
      useResilienceStore.getState().surfaces["pdf-viewer"]?.inCrashLoop,
    ).toBe(true);
  });

  it("does not flag a crash loop when crashes occur outside the configurable window", () => {
    useResilienceStore.getState().setCrashLoopWindowMs(5_000);
    useResilienceStore
      .getState()
      .recordCrash("sidebar", new Error("Crash 1"), { now: 1_000 });
    const second = useResilienceStore
      .getState()
      .recordCrash("sidebar", new Error("Crash 2"), { now: 10_000 });

    expect(second.crashLoopDetected).toBe(false);
    expect(second.crashCountInWindow).toBe(1);
    expect(useResilienceStore.getState().surfaces.sidebar?.inCrashLoop).toBe(
      false,
    );
  });

  it("activates safe mode, resolves the active incident, and clears the crash loop", () => {
    useResilienceStore
      .getState()
      .recordCrash("editor", new Error("Crash 1"), { now: 1_000 });
    useResilienceStore
      .getState()
      .recordCrash("editor", new Error("Crash 2"), { now: 2_000 });

    expect(useResilienceStore.getState().surfaces.editor?.inCrashLoop).toBe(
      true,
    );

    useResilienceStore.getState().activateSafeMode("editor");

    const surface = useResilienceStore.getState().surfaces.editor;
    expect(surface?.safeModeActive).toBe(true);
    expect(surface?.inCrashLoop).toBe(false);
    expect(surface?.activeIncident).toBeNull();
    expect(surface?.recentCrashTimestamps).toEqual([]);

    const latestIncident = useResilienceStore.getState().incidents[0];
    expect(latestIncident?.resolved).toBe(true);
    expect(latestIncident?.recoveryAction).toBe("safe-mode");
  });

  it("caps stored incidents in memory", () => {
    for (let i = 0; i < MAX_STORED_INCIDENTS + 15; i += 1) {
      useResilienceStore
        .getState()
        .recordCrash("preview", new Error(`Crash ${i}`), { now: i * 1000 });
    }
    expect(useResilienceStore.getState().incidents.length).toBe(
      MAX_STORED_INCIDENTS,
    );
  });

  it("builds a sanitized diagnostic report with metadata and no document content", () => {
    const err = new Error("Unexpected parser state");
    const incident = useResilienceStore
      .getState()
      .recordCrash("workspace-route", err, { now: 1_700_000_000_000 });

    const json = buildDiagnosticReport({
      surfaceId: "workspace-route",
      error: err,
      appVersion: "1.4.0",
      incident,
    });
    const parsed = JSON.parse(json) as {
      appVersion: string;
      surfaceId: string;
      timestamp: string;
      error: { name: string; message: string; stack?: string };
      recentIncidents: Array<{ surfaceId: string; message: string }>;
    };

    expect(parsed.appVersion).toBe("1.4.0");
    expect(parsed.surfaceId).toBe("workspace-route");
    expect(parsed.timestamp).toBe(new Date(1_700_000_000_000).toISOString());
    expect(parsed.error.message).toBe("Unexpected parser state");
    expect(parsed.recentIncidents).toHaveLength(1);
    expect(parsed.recentIncidents[0]?.surfaceId).toBe("workspace-route");
  });
});
