import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import {
  checkSkillsInstalled,
  deleteInstalledSkill,
  getSkillCategories,
  getSkillContent,
  importSkillFromFolder,
  installScientificSkillsGlobal,
  listInstalledSkills,
  parseSkillCommandError,
  uninstallScientificSkills,
  type InstallResult,
  type SkillCategoryData,
  type SkillCommandError,
  type SkillEntryData,
  type SkillInfo,
  type SkillsStatus,
} from "@/lib/tauri/skills";

const STORAGE_KEY = "scientific-skills-installed";

export type InstallViewState =
  | { status: "idle" }
  | { status: "installing"; logs: string[] }
  | { status: "complete"; logs: string[]; result: InstallResult }
  | { status: "install_failed"; logs: string[]; error: SkillCommandError };

export type SkillActionKind = "import" | "delete" | "uninstall";

export interface SkillActionError {
  action: SkillActionKind;
  error: SkillCommandError;
  target?: SkillEntryData;
  sourcePath?: string;
}

export interface ScientificSkillsState {
  categories: SkillCategoryData[];
  selectedCategoryId: string | null;
  status: SkillsStatus | null;
  installedSkills: SkillInfo[];
  isLoadingStatus: boolean;
  isLoadingCategories: boolean;
  statusLoadError: SkillCommandError | null;
  categoriesLoadError: SkillCommandError | null;
  loadError: SkillCommandError | null;
  actionError: SkillActionError | null;
  installState: InstallViewState;
  isImporting: boolean;
  isUninstalling: boolean;
  deletingSkillFolder: string | null;
  selectedSkill: SkillEntryData | null;
  skillContent: string | null;
  isLoadingContent: boolean;
  contentError: SkillCommandError | null;
}

type Action =
  | { type: "LOAD_STATUS_START" }
  | {
      type: "LOAD_STATUS_SUCCESS";
      status: SkillsStatus;
      installedSkills: SkillInfo[];
    }
  | { type: "LOAD_STATUS_ERROR"; error: SkillCommandError }
  | { type: "LOAD_CATEGORIES_START" }
  | { type: "LOAD_CATEGORIES_SUCCESS"; categories: SkillCategoryData[] }
  | { type: "LOAD_CATEGORIES_ERROR"; error: SkillCommandError }
  | { type: "DISMISS_LOAD_ERROR" }
  | { type: "SELECT_CATEGORY"; id: string }
  | { type: "INSTALL_START" }
  | { type: "INSTALL_LOG"; line: string }
  | { type: "INSTALL_COMPLETE"; result: InstallResult }
  | { type: "INSTALL_FAILED"; error: SkillCommandError }
  | { type: "INSTALL_RESET" }
  | { type: "IMPORT_START" }
  | { type: "IMPORT_END" }
  | { type: "IMPORT_ERROR"; error: SkillCommandError; sourcePath?: string }
  | { type: "UNINSTALL_START" }
  | { type: "UNINSTALL_END" }
  | { type: "UNINSTALL_ERROR"; error: SkillCommandError }
  | { type: "DELETE_START"; folder: string }
  | { type: "DELETE_END" }
  | { type: "DELETE_ERROR"; error: SkillCommandError; target: SkillEntryData }
  | { type: "DISMISS_ACTION_ERROR" }
  | { type: "CONTENT_CLEAR" }
  | { type: "CONTENT_START"; skill: SkillEntryData }
  | { type: "CONTENT_SUCCESS"; content: string }
  | { type: "CONTENT_ERROR"; error: SkillCommandError };

const initialState: ScientificSkillsState = {
  categories: [],
  selectedCategoryId: null,
  status: null,
  installedSkills: [],
  isLoadingStatus: true,
  isLoadingCategories: true,
  statusLoadError: null,
  categoriesLoadError: null,
  loadError: null,
  actionError: null,
  installState: { status: "idle" },
  isImporting: false,
  isUninstalling: false,
  deletingSkillFolder: null,
  selectedSkill: null,
  skillContent: null,
  isLoadingContent: false,
  contentError: null,
};

export function scientificSkillsReducer(
  state: ScientificSkillsState,
  action: Action,
): ScientificSkillsState {
  switch (action.type) {
    case "LOAD_STATUS_START":
      return { ...state, isLoadingStatus: true };
    case "LOAD_STATUS_SUCCESS":
      return {
        ...state,
        isLoadingStatus: false,
        status: action.status,
        installedSkills: action.installedSkills,
        statusLoadError: null,
        loadError: state.categoriesLoadError,
      };
    case "LOAD_STATUS_ERROR":
      return {
        ...state,
        isLoadingStatus: false,
        status: null,
        installedSkills: [],
        statusLoadError: action.error,
        loadError: action.error,
      };
    case "LOAD_CATEGORIES_START":
      return { ...state, isLoadingCategories: true };
    case "LOAD_CATEGORIES_SUCCESS":
      return {
        ...state,
        isLoadingCategories: false,
        categories: action.categories,
        selectedCategoryId:
          state.selectedCategoryId ?? action.categories[0]?.id ?? null,
        categoriesLoadError: null,
        loadError: state.statusLoadError,
      };
    case "LOAD_CATEGORIES_ERROR":
      return {
        ...state,
        isLoadingCategories: false,
        categoriesLoadError: action.error,
        loadError: state.statusLoadError ?? action.error,
      };
    case "DISMISS_LOAD_ERROR":
      return {
        ...state,
        statusLoadError: null,
        categoriesLoadError: null,
        loadError: null,
      };
    case "SELECT_CATEGORY":
      return {
        ...state,
        selectedCategoryId: action.id,
        selectedSkill: null,
        skillContent: null,
        isLoadingContent: false,
        contentError: null,
      };
    case "INSTALL_START":
      return {
        ...state,
        actionError: null,
        installState: {
          status: "installing",
          logs: ["Preparing installer..."],
        },
      };
    case "INSTALL_LOG": {
      if (state.installState.status !== "installing") return state;
      const logs = state.installState.logs;
      if (logs[logs.length - 1] === action.line) return state;
      return {
        ...state,
        installState: {
          status: "installing",
          logs: [...logs, action.line],
        },
      };
    }
    case "INSTALL_COMPLETE": {
      const logs =
        state.installState.status === "installing"
          ? state.installState.logs
          : [];
      return {
        ...state,
        installState: {
          status: "complete",
          logs,
          result: action.result,
        },
      };
    }
    case "INSTALL_FAILED": {
      const prevLogs =
        state.installState.status === "installing"
          ? state.installState.logs
          : [];
      return {
        ...state,
        installState: {
          status: "install_failed",
          logs: [...prevLogs, action.error.user_message],
          error: action.error,
        },
      };
    }
    case "INSTALL_RESET":
      return {
        ...state,
        installState: { status: "idle" },
      };
    case "IMPORT_START":
      return { ...state, isImporting: true, actionError: null };
    case "IMPORT_END":
      return { ...state, isImporting: false };
    case "IMPORT_ERROR":
      return {
        ...state,
        isImporting: false,
        actionError: {
          action: "import",
          error: action.error,
          sourcePath: action.sourcePath,
        },
      };
    case "UNINSTALL_START":
      return { ...state, isUninstalling: true, actionError: null };
    case "UNINSTALL_END":
      return { ...state, isUninstalling: false };
    case "UNINSTALL_ERROR":
      return {
        ...state,
        isUninstalling: false,
        actionError: {
          action: "uninstall",
          error: action.error,
        },
      };
    case "DELETE_START":
      return {
        ...state,
        deletingSkillFolder: action.folder,
        actionError: null,
      };
    case "DELETE_END":
      return { ...state, deletingSkillFolder: null };
    case "DELETE_ERROR":
      return {
        ...state,
        deletingSkillFolder: null,
        actionError: {
          action: "delete",
          error: action.error,
          target: action.target,
        },
      };
    case "DISMISS_ACTION_ERROR":
      return { ...state, actionError: null };
    case "CONTENT_CLEAR":
      return {
        ...state,
        selectedSkill: null,
        skillContent: null,
        isLoadingContent: false,
        contentError: null,
      };
    case "CONTENT_START":
      return {
        ...state,
        selectedSkill: action.skill,
        skillContent: null,
        isLoadingContent: true,
        contentError: null,
      };
    case "CONTENT_SUCCESS":
      return {
        ...state,
        skillContent: action.content,
        isLoadingContent: false,
        contentError: null,
      };
    case "CONTENT_ERROR":
      return {
        ...state,
        skillContent: null,
        isLoadingContent: false,
        contentError: action.error,
      };
    default:
      return state;
  }
}

export function useScientificSkills() {
  const [state, dispatch] = useReducer(scientificSkillsReducer, initialState);
  const mountedRef = useRef(true);
  const installBackendLogSeenRef = useRef(false);
  const contentRequestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const unlisten = listen<string>("skills-install-log", (event) => {
      if (!mountedRef.current) return;
      installBackendLogSeenRef.current = true;
      dispatch({ type: "INSTALL_LOG", line: event.payload });
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const loadStatus = useCallback(async () => {
    dispatch({ type: "LOAD_STATUS_START" });
    try {
      const [gs, skills] = await Promise.all([
        checkSkillsInstalled(null),
        listInstalledSkills(null),
      ]);
      if (!mountedRef.current) return;
      dispatch({
        type: "LOAD_STATUS_SUCCESS",
        status: gs,
        installedSkills: skills,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      dispatch({
        type: "LOAD_STATUS_ERROR",
        error: parseSkillCommandError(
          err,
          "Couldn't check installed skills. Please try again.",
        ),
      });
    }
  }, []);

  const loadCategories = useCallback(async () => {
    dispatch({ type: "LOAD_CATEGORIES_START" });
    try {
      const cats = await getSkillCategories();
      if (!mountedRef.current) return;
      dispatch({ type: "LOAD_CATEGORIES_SUCCESS", categories: cats });
    } catch (err) {
      if (!mountedRef.current) return;
      dispatch({
        type: "LOAD_CATEGORIES_ERROR",
        error: parseSkillCommandError(
          err,
          "Couldn't load skill categories. Please try again.",
        ),
      });
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadCategories();
  }, [loadStatus, loadCategories]);

  const retryLoad = useCallback(async () => {
    dispatch({ type: "DISMISS_LOAD_ERROR" });
    await Promise.all([loadStatus(), loadCategories()]);
  }, [loadStatus, loadCategories]);

  const startInstall = useCallback(async () => {
    installBackendLogSeenRef.current = false;
    let noBackendLogTimer: number | undefined;
    dispatch({ type: "INSTALL_START" });

    try {
      noBackendLogTimer = window.setTimeout(() => {
        if (installBackendLogSeenRef.current || !mountedRef.current) return;
        dispatch({
          type: "INSTALL_LOG",
          line: "Waiting for the installer command to start...",
        });
      }, 2500);

      await new Promise((resolve) => window.setTimeout(resolve, 150));
      if (!mountedRef.current) return;

      const result = await installScientificSkillsGlobal();
      if (noBackendLogTimer !== undefined) {
        window.clearTimeout(noBackendLogTimer);
      }
      if (!mountedRef.current) return;
      dispatch({ type: "INSTALL_COMPLETE", result });
      localStorage.setItem(STORAGE_KEY, "true");
      await loadStatus();
    } catch (err) {
      if (noBackendLogTimer !== undefined) {
        window.clearTimeout(noBackendLogTimer);
      }
      if (!mountedRef.current) return;
      dispatch({
        type: "INSTALL_FAILED",
        error: parseSkillCommandError(
          err,
          "Couldn't install scientific skills. Please try again.",
        ),
      });
    }
  }, [loadStatus]);

  const resetInstall = useCallback(() => {
    dispatch({ type: "INSTALL_RESET" });
  }, []);

  const uninstallAll = useCallback(async () => {
    dispatch({ type: "UNINSTALL_START" });
    try {
      await uninstallScientificSkills(null);
      if (!mountedRef.current) return;
      await loadStatus();
      const gsAfter = await checkSkillsInstalled(null);
      if (!mountedRef.current) return;
      if (!gsAfter.installed) {
        localStorage.removeItem(STORAGE_KEY);
      }
      toast.success("All skills uninstalled");
      dispatch({ type: "UNINSTALL_END" });
    } catch (err) {
      if (!mountedRef.current) return;
      dispatch({
        type: "UNINSTALL_ERROR",
        error: parseSkillCommandError(
          err,
          "Couldn't uninstall skills. Please try again.",
        ),
      });
    }
  }, [loadStatus]);

  const importSkillFromPath = useCallback(
    async (sourcePath: string) => {
      dispatch({ type: "IMPORT_START" });
      try {
        const skills = await importSkillFromFolder(sourcePath);
        if (!mountedRef.current) return;
        localStorage.setItem(STORAGE_KEY, "true");
        await loadStatus();
        if (!mountedRef.current) return;
        dispatch({ type: "SELECT_CATEGORY", id: "imported" });
        dispatch({ type: "IMPORT_END" });
        toast.success("Skill imported", {
          description:
            skills.length === 1
              ? skills[0]?.name
              : `${skills.length} skills imported`,
        });
      } catch (err) {
        if (!mountedRef.current) return;
        dispatch({
          type: "IMPORT_ERROR",
          error: parseSkillCommandError(
            err,
            "Couldn't import skill from the selected folder.",
          ),
          sourcePath,
        });
      }
    },
    [loadStatus],
  );

  const importSkill = useCallback(async () => {
    dispatch({ type: "IMPORT_START" });
    try {
      const selectedFolder = await open({
        directory: true,
        multiple: false,
        title: "Import Claude Skill Folder",
      });

      if (typeof selectedFolder !== "string") {
        if (mountedRef.current) dispatch({ type: "IMPORT_END" });
        return;
      }

      await importSkillFromPath(selectedFolder);
    } catch (err) {
      if (!mountedRef.current) return;
      dispatch({
        type: "IMPORT_ERROR",
        error: parseSkillCommandError(
          err,
          "Couldn't open folder picker to import a skill.",
        ),
      });
    }
  }, [importSkillFromPath]);

  const deleteSkill = useCallback(
    async (target: SkillEntryData): Promise<boolean> => {
      dispatch({ type: "DELETE_START", folder: target.folder });
      try {
        await deleteInstalledSkill(target.folder);
        if (!mountedRef.current) return false;
        toast.success("Skill deleted", {
          description: target.name,
        });
        dispatch({ type: "DELETE_END" });
        await loadStatus();
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        dispatch({
          type: "DELETE_ERROR",
          error: parseSkillCommandError(
            err,
            `Couldn't delete ${target.name}. Please try again.`,
          ),
          target,
        });
        return false;
      }
    },
    [loadStatus],
  );

  const retryActionError = useCallback(async () => {
    const current = state.actionError;
    if (!current) return;
    if (current.action === "uninstall") {
      await uninstallAll();
    } else if (current.action === "delete" && current.target) {
      await deleteSkill(current.target);
    } else if (current.action === "import") {
      if (current.sourcePath) {
        await importSkillFromPath(current.sourcePath);
      } else {
        await importSkill();
      }
    }
  }, [
    state.actionError,
    uninstallAll,
    deleteSkill,
    importSkillFromPath,
    importSkill,
  ]);

  const fetchSkillContent = useCallback(async (skill: SkillEntryData) => {
    const requestSeq = ++contentRequestSeqRef.current;
    dispatch({ type: "CONTENT_START", skill });
    try {
      const content = await getSkillContent(skill.folder, null);
      if (!mountedRef.current || contentRequestSeqRef.current !== requestSeq) {
        return;
      }
      dispatch({ type: "CONTENT_SUCCESS", content });
    } catch (err) {
      if (!mountedRef.current || contentRequestSeqRef.current !== requestSeq) {
        return;
      }
      dispatch({
        type: "CONTENT_ERROR",
        error: parseSkillCommandError(
          err,
          "Couldn't load skill documentation. Please try again.",
        ),
      });
    }
  }, []);

  const selectSkill = useCallback(
    async (skill: SkillEntryData) => {
      if (state.selectedSkill?.folder === skill.folder) {
        contentRequestSeqRef.current++;
        dispatch({ type: "CONTENT_CLEAR" });
        return;
      }
      await fetchSkillContent(skill);
    },
    [state.selectedSkill?.folder, fetchSkillContent],
  );

  const clearSelectedSkill = useCallback(() => {
    contentRequestSeqRef.current++;
    dispatch({ type: "CONTENT_CLEAR" });
  }, []);

  const retrySkillContent = useCallback(async () => {
    if (!state.selectedSkill) return;
    await fetchSkillContent(state.selectedSkill);
  }, [state.selectedSkill, fetchSkillContent]);

  const selectCategory = useCallback((id: string) => {
    contentRequestSeqRef.current++;
    dispatch({ type: "SELECT_CATEGORY", id });
  }, []);

  const dismissLoadError = useCallback(() => {
    dispatch({ type: "DISMISS_LOAD_ERROR" });
  }, []);

  const dismissActionError = useCallback(() => {
    dispatch({ type: "DISMISS_ACTION_ERROR" });
  }, []);

  const displayCategories = useMemo<SkillCategoryData[]>(() => {
    const knownSkillFolders = new Set(
      state.categories.flatMap((category) =>
        category.skills.map((skill) => skill.folder),
      ),
    );
    const importedSkills = state.installedSkills.filter(
      (skill) => !knownSkillFolders.has(skill.folder),
    );
    if (importedSkills.length === 0) return state.categories;
    return [
      ...state.categories,
      {
        id: "imported",
        name: "Imported Skills",
        icon: "settings",
        skill_count: importedSkills.length,
        skills: importedSkills.map((skill) => ({
          name: skill.name,
          folder: skill.folder,
        })),
      },
    ];
  }, [state.categories, state.installedSkills]);

  const installedSkillFolders = useMemo(
    () => new Set(state.installedSkills.map((skill) => skill.folder)),
    [state.installedSkills],
  );

  const totalSkills = useMemo(
    () => displayCategories.reduce((sum, c) => sum + c.skill_count, 0),
    [displayCategories],
  );

  const selectedCategory = useMemo(
    () =>
      displayCategories.find((c) => c.id === state.selectedCategoryId) ??
      displayCategories[0] ??
      null,
    [displayCategories, state.selectedCategoryId],
  );

  const isInstalled = state.status?.installed ?? false;

  return {
    ...state,
    displayCategories,
    installedSkillFolders,
    totalSkills,
    selectedCategory,
    isInstalled,
    selectCategory,
    retryLoad,
    startInstall,
    resetInstall,
    uninstallAll,
    importSkill,
    deleteSkill,
    retryActionError,
    dismissLoadError,
    dismissActionError,
    selectSkill,
    clearSelectedSkill,
    retrySkillContent,
  };
}
