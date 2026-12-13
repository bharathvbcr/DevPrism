import { create } from "zustand";
import { useDocumentStore } from "@/stores/document-store";

export type ResilienceSurfaceId =
  | "sidebar"
  | "editor"
  | "assistant"
  | "preview"
  | "pdf-viewer"
  | "workspace-route"
  | "career-route"
  | "debug-route"
  | "app-root";

export const DEFAULT_CRASH_LOOP_WINDOW_MS = 30_000;
export const MAX_STORED_INCIDENTS = 50;

export interface ResilienceIncident {
  id: string;
  surfaceId: ResilienceSurfaceId;
  name: string;
  message: string;
  stack?: string;
  componentStack?: string;
  timestamp: number;
  crashCountInWindow: number;
  crashLoopDetected: boolean;
  resolved: boolean;
  recoveryAction?: string;
}

export interface SurfaceResilienceState {
  surfaceId: ResilienceSurfaceId;
  activeIncident: ResilienceIncident | null;
  crashCount: number;
  lastCrashAt: number | null;
  recentCrashTimestamps: number[];
  inCrashLoop: boolean;
  safeModeActive: boolean;
}

export interface RecordCrashOptions {
  componentStack?: string;
  now?: number;
}

export interface ResolveSurfaceOptions {
  recoveryAction?: string;
  safeMode?: boolean;
  resetCrashWindow?: boolean;
}

interface ResilienceState {
  incidents: ResilienceIncident[];
  surfaces: Partial<Record<ResilienceSurfaceId, SurfaceResilienceState>>;
  crashLoopWindowMs: number;
  recordCrash: (
    surfaceId: ResilienceSurfaceId,
    error: unknown,
    options?: RecordCrashOptions,
  ) => ResilienceIncident;
  resolveSurface: (
    surfaceId: ResilienceSurfaceId,
    options?: ResolveSurfaceOptions,
  ) => void;
  activateSafeMode: (surfaceId: ResilienceSurfaceId) => void;
  clearSafeMode: (surfaceId: ResilienceSurfaceId) => void;
  setCrashLoopWindowMs: (windowMs: number) => void;
  clearIncidents: () => void;
  reset: () => void;
}

let incidentSequence = 0;

function createIncidentId(surfaceId: ResilienceSurfaceId, now: number): string {
  incidentSequence += 1;
  return `${surfaceId}-${now}-${incidentSequence}`;
}

export function normalizeError(error: unknown): {
  name: string;
  message: string;
  stack?: string;
} {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || "An unexpected error occurred.",
      stack: error.stack,
    };
  }
  if (typeof error === "string") {
    return {
      name: "Error",
      message: error || "An unexpected error occurred.",
    };
  }
  if (error && typeof error === "object" && "message" in error) {
    const maybeMessage = (error as { message?: unknown }).message;
    const maybeName = (error as { name?: unknown }).name;
    const maybeStack = (error as { stack?: unknown }).stack;
    return {
      name: typeof maybeName === "string" && maybeName ? maybeName : "Error",
      message:
        typeof maybeMessage === "string" && maybeMessage
          ? maybeMessage
          : String(error),
      stack: typeof maybeStack === "string" ? maybeStack : undefined,
    };
  }
  return {
    name: "Error",
    message: error == null ? "An unexpected error occurred." : String(error),
  };
}

export const useResilienceStore = create<ResilienceState>((set, get) => ({
  incidents: [],
  surfaces: {},
  crashLoopWindowMs: DEFAULT_CRASH_LOOP_WINDOW_MS,

  recordCrash: (surfaceId, error, options) => {
    const now = options?.now ?? Date.now();
    const { crashLoopWindowMs, surfaces, incidents } = get();
    const normalized = normalizeError(error);
    const prev = surfaces[surfaceId];
    const windowTimestamps = [
      ...(prev?.recentCrashTimestamps ?? []),
      now,
    ].filter((ts) => now - ts <= crashLoopWindowMs);
    const crashLoopDetected = windowTimestamps.length >= 2;

    const incident: ResilienceIncident = {
      id: createIncidentId(surfaceId, now),
      surfaceId,
      name: normalized.name,
      message: normalized.message,
      stack: normalized.stack,
      componentStack: options?.componentStack,
      timestamp: now,
      crashCountInWindow: windowTimestamps.length,
      crashLoopDetected,
      resolved: false,
    };

    const nextSurface: SurfaceResilienceState = {
      surfaceId,
      activeIncident: incident,
      crashCount: (prev?.crashCount ?? 0) + 1,
      lastCrashAt: now,
      recentCrashTimestamps: windowTimestamps,
      inCrashLoop: crashLoopDetected,
      safeModeActive: prev?.safeModeActive ?? false,
    };

    const nextIncidents = [incident, ...incidents].slice(
      0,
      MAX_STORED_INCIDENTS,
    );

    set({
      incidents: nextIncidents,
      surfaces: {
        ...surfaces,
        [surfaceId]: nextSurface,
      },
    });

    return incident;
  },

  resolveSurface: (surfaceId, options) => {
    const { surfaces, incidents } = get();
    const prev = surfaces[surfaceId];
    if (!prev) return;

    const activeId = prev.activeIncident?.id;
    const nextIncidents = activeId
      ? incidents.map((inc) =>
          inc.id === activeId
            ? {
                ...inc,
                resolved: true,
                recoveryAction: options?.recoveryAction ?? inc.recoveryAction,
              }
            : inc,
        )
      : incidents;

    set({
      incidents: nextIncidents,
      surfaces: {
        ...surfaces,
        [surfaceId]: {
          ...prev,
          activeIncident: null,
          inCrashLoop: options?.resetCrashWindow ? false : prev.inCrashLoop,
          recentCrashTimestamps: options?.resetCrashWindow
            ? []
            : prev.recentCrashTimestamps,
          safeModeActive:
            options?.safeMode !== undefined
              ? options.safeMode
              : prev.safeModeActive,
        },
      },
    });
  },

  activateSafeMode: (surfaceId) => {
    const { surfaces, incidents } = get();
    const prev = surfaces[surfaceId];
    const activeId = prev?.activeIncident?.id;
    const nextIncidents = activeId
      ? incidents.map((inc) =>
          inc.id === activeId
            ? {
                ...inc,
                resolved: true,
                recoveryAction: "safe-mode",
              }
            : inc,
        )
      : incidents;

    set({
      incidents: nextIncidents,
      surfaces: {
        ...surfaces,
        [surfaceId]: {
          surfaceId,
          activeIncident: null,
          crashCount: prev?.crashCount ?? 0,
          lastCrashAt: prev?.lastCrashAt ?? null,
          recentCrashTimestamps: [],
          inCrashLoop: false,
          safeModeActive: true,
        },
      },
    });
  },

  clearSafeMode: (surfaceId) => {
    const { surfaces } = get();
    const prev = surfaces[surfaceId];
    if (!prev) return;
    set({
      surfaces: {
        ...surfaces,
        [surfaceId]: {
          ...prev,
          safeModeActive: false,
        },
      },
    });
  },

  setCrashLoopWindowMs: (windowMs) => {
    set({ crashLoopWindowMs: Math.max(0, windowMs) });
  },

  clearIncidents: () => {
    set({ incidents: [], surfaces: {} });
  },

  reset: () => {
    incidentSequence = 0;
    set({
      incidents: [],
      surfaces: {},
      crashLoopWindowMs: DEFAULT_CRASH_LOOP_WINDOW_MS,
    });
  },
}));

export function getSurfaceResilienceStateSafe(
  surfaceId: ResilienceSurfaceId,
): SurfaceResilienceState | null {
  try {
    return useResilienceStore.getState().surfaces[surfaceId] ?? null;
  } catch {
    return null;
  }
}

export function getRecentIncidentsSafe(limit = 10): ResilienceIncident[] {
  try {
    return useResilienceStore.getState().incidents.slice(0, limit);
  } catch {
    return [];
  }
}

export function getDirtyFileCountSafe(): number {
  try {
    const files = useDocumentStore.getState().files;
    if (!Array.isArray(files)) return 0;
    return files.filter((f) => f.isDirty && f.content != null).length;
  } catch {
    return 0;
  }
}

export async function saveAllDirtyFilesSafe(): Promise<{
  ok: boolean;
  error?: string;
}> {
  try {
    await useDocumentStore.getState().saveAllFiles();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: normalizeError(err).message };
  }
}

export interface DiagnosticReportInput {
  surfaceId: ResilienceSurfaceId;
  error: unknown;
  appVersion?: string;
  incident?: ResilienceIncident | null;
  recentIncidents?: ResilienceIncident[];
}

/**
 * Builds a sanitized JSON diagnostic report free of any user document content.
 * Includes only app version, surface ID, timestamp, error message/stack, and
 * recent incident metadata.
 */
export function buildDiagnosticReport({
  surfaceId,
  error,
  appVersion,
  incident,
  recentIncidents,
}: DiagnosticReportInput): string {
  const normalized = normalizeError(error);
  const timestamp = new Date(incident?.timestamp ?? Date.now()).toISOString();
  const sanitizedIncidents = (
    recentIncidents ?? getRecentIncidentsSafe(10)
  ).map((item) => ({
    id: item.id,
    surfaceId: item.surfaceId,
    timestamp: new Date(item.timestamp).toISOString(),
    name: item.name,
    message: item.message,
    crashCountInWindow: item.crashCountInWindow,
    crashLoopDetected: item.crashLoopDetected,
    resolved: item.resolved,
    ...(item.recoveryAction ? { recoveryAction: item.recoveryAction } : {}),
  }));

  const report = {
    appVersion: appVersion?.trim() || "unknown",
    surfaceId,
    timestamp,
    error: {
      name: incident?.name ?? normalized.name,
      message: incident?.message ?? normalized.message,
      ...((incident?.stack ?? normalized.stack)
        ? { stack: incident?.stack ?? normalized.stack }
        : {}),
    },
    recentIncidents: sanitizedIncidents,
  };

  return JSON.stringify(report, null, 2);
}
