import { useState, useCallback, useEffect, useRef } from "react";
import { mkdir } from "@tauri-apps/plugin-fs";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { homeDir } from "@tauri-apps/api/path";
import { toast } from "sonner";
import { pickProjectFolder, pickProjectFiles } from "@/lib/platform-dialog";
import { isTauri } from "@/lib/runtime/is-tauri";
import {
  collectBrowserDropFiles,
  hasBrowserFileDrag,
} from "@/lib/browser-project/drag-drop";
import { stageBrowserFile } from "@/lib/browser-project/attachment-staging";
import { useSetupFlowStore } from "@/stores/setup-flow-store";
import { useProjectStore } from "@/stores/project-store";
import { useDocumentStore } from "@/stores/document-store";
import { useSettingsStore } from "@/stores/settings-store";
import { join } from "@/lib/tauri/fs";
import {
  setupNewProjectInSpace,
  formatNewProjectSetupToast,
} from "@/lib/space-project";
import type { TemplateDefinition } from "@/lib/template-registry";
import {
  createTemplateProject,
  ProjectFolderExistsError,
} from "@/lib/project-create";
import { getProjectNameError, normalizeProjectName } from "@/lib/project-name";
import { canUseAiAssist, suggestProjectName } from "@/lib/ai-assist";

export interface UseProjectCreationFormOptions {
  template: TemplateDefinition | null;
  active?: boolean;
  resetKey?: string | number | null;
  autoFocusDelayMs?: number;
  applySpaceCompileProfile?: boolean;
  formatSuccessLabel: (projectName: string) => string;
  onCreated?: () => void;
}

export interface UseProjectCreationFormResult {
  purpose: string;
  setPurpose: (value: string) => void;
  attachments: string[];
  projectFolder: string | null;
  projectName: string;
  projectNameError: string;
  isCreating: boolean;
  createError: string | null;
  setCreateError: (value: string | null) => void;
  isDragOver: boolean;
  refFilesOpen: boolean;
  setRefFilesOpen: (open: boolean) => void;
  locationOpen: boolean;
  setLocationOpen: (open: boolean) => void;
  nameSuggesting: boolean;
  canCreate: boolean;
  projectNameRef: React.RefObject<HTMLInputElement | null>;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  handleProjectNameChange: (value: string) => void;
  handleProjectNameBlur: () => void;
  handleChooseFolder: () => Promise<void>;
  handleAddAttachments: () => Promise<void>;
  handleRemoveAttachment: (path: string) => void;
  handleCreate: () => Promise<void>;
}

export function useProjectCreationForm({
  template,
  active = true,
  resetKey,
  autoFocusDelayMs = 100,
  applySpaceCompileProfile = false,
  formatSuccessLabel,
  onCreated,
}: UseProjectCreationFormOptions): UseProjectCreationFormResult {
  const [purpose, setPurpose] = useState("");
  const [attachments, setAttachments] = useState<string[]>([]);
  const [projectFolder, setProjectFolder] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [projectNameError, setProjectNameError] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [refFilesOpen, setRefFilesOpen] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);

  const projectNameRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // ── AI-suggested project name (from purpose) ──
  const aiNaming = useSettingsStore((s) => s.aiNaming);
  const [nameSuggesting, setNameSuggesting] = useState(false);
  const nameTouchedRef = useRef(false);
  const nameSuggestDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const nameSuggestRequestRef = useRef(0);

  // ── Store access ──
  const addRecentProject = useProjectStore((s) => s.addRecentProject);
  const lastProjectFolder = useProjectStore((s) => s.lastProjectFolder);
  const setLastProjectFolder = useProjectStore((s) => s.setLastProjectFolder);
  const openProject = useDocumentStore((s) => s.openProject);

  // ── Reset form when resetKey changes while active ──
  useEffect(() => {
    if (!active) {
      if (nameSuggestDebounceRef.current) {
        clearTimeout(nameSuggestDebounceRef.current);
        nameSuggestDebounceRef.current = null;
      }
      nameSuggestRequestRef.current += 1;
      setNameSuggesting(false);
      return;
    }
    if (resetKey == null) return;

    if (nameSuggestDebounceRef.current) {
      clearTimeout(nameSuggestDebounceRef.current);
      nameSuggestDebounceRef.current = null;
    }
    nameSuggestRequestRef.current += 1;
    setPurpose("");
    setAttachments([]);
    setProjectName("");
    setProjectNameError("");
    setCreateError(null);
    setRefFilesOpen(false);
    setLocationOpen(false);
    nameTouchedRef.current = false;
    setNameSuggesting(false);
  }, [active, resetKey]);

  // ── Auto-focus project name field ──
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(
      () => projectNameRef.current?.focus(),
      autoFocusDelayMs,
    );
    return () => clearTimeout(timer);
  }, [active, resetKey, autoFocusDelayMs]);

  // ── Default project folder resolution ──
  useEffect(() => {
    if (projectFolder) return;
    if (lastProjectFolder) {
      setProjectFolder(lastProjectFolder);
      return;
    }
    if (!isTauri()) return;

    let cancelled = false;
    homeDir()
      .then((home) => join(home, "Documents", "DevPrism"))
      .then(async (dir) => {
        await mkdir(dir, { recursive: true }).catch(() => {});
        if (!cancelled) {
          setProjectFolder(dir);
        }
      })
      .catch((err) =>
        console.warn("Failed to resolve default project folder:", err),
      );

    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Debounced AI name suggestion from the purpose text ──
  // Only prefills while the user has not manually edited the name field.
  useEffect(() => {
    if (nameSuggestDebounceRef.current) {
      clearTimeout(nameSuggestDebounceRef.current);
      nameSuggestDebounceRef.current = null;
    }

    if (!active) return;
    if (!aiNaming || !canUseAiAssist()) return;
    if (nameTouchedRef.current) return;

    const goal = purpose.trim();
    if (goal.length < 12) return;

    nameSuggestDebounceRef.current = setTimeout(() => {
      const id = ++nameSuggestRequestRef.current;
      setNameSuggesting(true);
      void suggestProjectName(goal)
        .then((suggested) => {
          if (id !== nameSuggestRequestRef.current) return;
          if (nameTouchedRef.current) return;
          const normalized = normalizeProjectName(suggested);
          if (normalized) {
            setProjectName(normalized);
            setProjectNameError("");
          }
        })
        .catch(() => {
          // Passive/background AI: fail silently.
        })
        .finally(() => {
          if (id === nameSuggestRequestRef.current) setNameSuggesting(false);
        });
    }, 800);

    return () => {
      if (nameSuggestDebounceRef.current) {
        clearTimeout(nameSuggestDebounceRef.current);
        nameSuggestDebounceRef.current = null;
      }
    };
  }, [purpose, aiNaming, active]);

  // ── Drag-drop for reference files (Tauri + Browser) ──
  useEffect(() => {
    if (!active) {
      setIsDragOver(false);
      return;
    }

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    if (isTauri()) {
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (cancelled) return;
          const { type } = event.payload;
          if (type === "enter") {
            setIsDragOver(true);
            setRefFilesOpen(true);
          } else if (type === "drop") {
            setIsDragOver(false);
            const paths = (event.payload as { paths: string[] }).paths;
            if (paths?.length > 0) {
              setAttachments((prev) => [
                ...prev,
                ...paths.filter((p) => !prev.includes(p)),
              ]);
            }
          } else if (type === "leave") {
            setIsDragOver(false);
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    }

    const onDragOver = (event: DragEvent) => {
      if (!hasBrowserFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      setIsDragOver(true);
      setRefFilesOpen(true);
    };
    const onDragLeave = () => setIsDragOver(false);
    const onDrop = (event: DragEvent) => {
      if (isTauri() || !hasBrowserFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      setIsDragOver(false);
      const dataTransfer = event.dataTransfer;
      if (!dataTransfer) return;
      void collectBrowserDropFiles(dataTransfer).then((items) => {
        if (cancelled || items.length === 0) return;
        setAttachments((prev) => [
          ...prev,
          ...items
            .map((item) => stageBrowserFile(item.file))
            .filter((p) => !prev.includes(p)),
        ]);
      });
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      cancelled = true;
      unlisten?.();
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [active]);

  // ── Field & file handlers ──
  const handleProjectNameChange = useCallback((value: string) => {
    nameTouchedRef.current = true;
    setProjectName(value);
    setProjectNameError("");
  }, []);

  const handleProjectNameBlur = useCallback(() => {
    setProjectNameError(getProjectNameError(projectName) ?? "");
  }, [projectName]);

  const handleChooseFolder = useCallback(async () => {
    const selected = await pickProjectFolder({
      title: "Choose Location for New Project",
    });
    if (selected) {
      setProjectFolder(selected);
      setLastProjectFolder(selected);
    }
  }, [setLastProjectFolder]);

  const handleAddAttachments = useCallback(async () => {
    const selected = await pickProjectFiles({
      multiple: true,
      title: "Add Reference Files",
    });
    if (selected) {
      setAttachments((prev) => [
        ...prev,
        ...selected.filter((p) => !prev.includes(p)),
      ]);
    }
  }, []);

  const handleRemoveAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((p) => p !== path));
  }, []);

  // ── Create project ──
  const handleCreate = useCallback(async () => {
    const name = normalizeProjectName(projectName);
    const nameError = getProjectNameError(projectName);
    if (!template || !projectFolder || nameError) {
      setProjectNameError(nameError ?? "");
      return;
    }
    setIsCreating(true);
    setCreateError(null);

    try {
      const { projectPath, mainTexPath } = await createTemplateProject({
        projectFolder,
        projectName: name,
        template,
        attachments,
        purpose,
      });

      setLastProjectFolder(projectFolder);
      const setup = applySpaceCompileProfile
        ? await setupNewProjectInSpace(projectPath, { mainTexPath })
        : await setupNewProjectInSpace(projectPath);
      addRecentProject(projectPath);
      await openProject(projectPath);
      useSetupFlowStore.getState().completeOnboarding();
      const toastMsg = formatNewProjectSetupToast(
        setup,
        formatSuccessLabel(name),
      );
      toast.success(toastMsg);
      onCreated?.();
    } catch (err) {
      if (err instanceof ProjectFolderExistsError) {
        setProjectNameError(err.message);
        return;
      }
      console.error("Failed to create project:", err);
      setCreateError(
        err instanceof Error ? err.message : "Could not create the project.",
      );
    } finally {
      setIsCreating(false);
    }
  }, [
    addRecentProject,
    applySpaceCompileProfile,
    attachments,
    formatSuccessLabel,
    onCreated,
    openProject,
    projectFolder,
    projectName,
    purpose,
    setLastProjectFolder,
    template,
  ]);

  const canCreate = Boolean(
    template && projectFolder && !getProjectNameError(projectName),
  );

  return {
    purpose,
    setPurpose,
    attachments,
    projectFolder,
    projectName,
    projectNameError,
    isCreating,
    createError,
    setCreateError,
    isDragOver,
    refFilesOpen,
    setRefFilesOpen,
    locationOpen,
    setLocationOpen,
    nameSuggesting,
    canCreate,
    projectNameRef,
    textareaRef,
    handleProjectNameChange,
    handleProjectNameBlur,
    handleChooseFolder,
    handleAddAttachments,
    handleRemoveAttachment,
    handleCreate,
  };
}
