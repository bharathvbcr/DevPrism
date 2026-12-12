import type {
  CreateVariantOptions,
  UpdateVariantPatch,
  VariantFileDiff,
  VariantInfo,
} from "@/lib/tauri/variants";
import { useVariantsStore, type VariantsState } from "@/stores/variants-store";

export interface ResumeVariantsState {
  ownerRoot: string | null;
  activeVariantId: string | null;
  variants: VariantInfo[];
  selectedVariant: VariantInfo | null;
  loading: boolean;
  switching: boolean;

  sync: (projectRoot: string | null) => Promise<void>;
  refresh: () => Promise<void>;
  get: (variantId: string) => Promise<VariantInfo>;
  create: (
    name: string,
    jd?: string,
    status?: string,
    options?: CreateVariantOptions,
  ) => Promise<VariantInfo>;
  update: (
    variantId: string,
    patch: UpdateVariantPatch,
  ) => Promise<VariantInfo>;
  bindJd: (
    variantId: string,
    jdText: string,
    company?: string,
    role?: string,
  ) => Promise<VariantInfo>;
  remove: (variantId: string) => Promise<void>;
  switchTo: (variantId: string | null) => Promise<void>;
  diff: (variantId: string) => Promise<VariantFileDiff[]>;
}

const defaultResumeSwitchTo = (variantId: string | null) =>
  useVariantsStore.getState().switchTo(variantId, { resetTabs: true });

const defaultResumeCreate = (
  name: string,
  jd?: string,
  status?: string,
  options?: CreateVariantOptions,
) =>
  useVariantsStore
    .getState()
    .create(name, jd, status, options, { resetTabs: true });

const defaultResumeRemove = (variantId: string) =>
  useVariantsStore.getState().remove(variantId, { resetTabs: true });

let lastSourceState: VariantsState | null = null;
let lastProjectedState: ResumeVariantsState | null = null;

function projectResumeState(state: VariantsState): ResumeVariantsState {
  if (state === lastSourceState && lastProjectedState) {
    return lastProjectedState;
  }
  const initial = useVariantsStore.getInitialState();
  const projected: ResumeVariantsState = {
    ownerRoot: state.ownerRoot,
    activeVariantId: state.activeVariantId,
    variants: state.variants,
    selectedVariant: state.selectedVariant,
    loading: state.loading,
    switching: state.switching,
    sync: state.sync,
    refresh: state.refresh,
    get: state.get,
    create:
      state.create === initial.create ? defaultResumeCreate : state.create,
    update: state.update,
    bindJd: state.bindJd,
    remove:
      state.remove === initial.remove ? defaultResumeRemove : state.remove,
    switchTo:
      state.switchTo === initial.switchTo
        ? defaultResumeSwitchTo
        : state.switchTo,
    diff: state.diff,
  };
  lastSourceState = state;
  lastProjectedState = projected;
  return projected;
}

type ResumeVariantsSetState = (
  partial:
    | ResumeVariantsState
    | Partial<ResumeVariantsState>
    | ((
        state: ResumeVariantsState,
      ) => ResumeVariantsState | Partial<ResumeVariantsState>),
) => void;

interface ResumeVariantsStoreFacade {
  (): ResumeVariantsState;
  <T>(selector: (state: ResumeVariantsState) => T): T;
  getState: () => ResumeVariantsState;
  getInitialState: () => ResumeVariantsState;
  setState: ResumeVariantsSetState;
  subscribe: (
    listener: (
      state: ResumeVariantsState,
      prevState: ResumeVariantsState,
    ) => void,
  ) => () => void;
}

function useResumeVariantsStoreImpl(): ResumeVariantsState;
function useResumeVariantsStoreImpl<T>(
  selector: (state: ResumeVariantsState) => T,
): T;
function useResumeVariantsStoreImpl<T>(
  selector?: (state: ResumeVariantsState) => T,
): T | ResumeVariantsState {
  return useVariantsStore((state) => {
    const projected = projectResumeState(state);
    return selector ? selector(projected) : projected;
  });
}

/**
 * Thin facade over `useVariantsStore` for resume organizer and tailoring studio
 * callers. Reads and writes the shared variant cache in `useVariantsStore`,
 * defaulting `switchTo` (and switch side-effects in `create`/`remove`) to
 * `{ resetTabs: true }`.
 *
 * @deprecated Follow-up deprecation candidate: migrate remaining callers to
 * `useVariantsStore` directly (passing `{ resetTabs: true }` where needed) and
 * remove this facade along with the legacy Rust forwarding aliases.
 */
export const useResumeVariantsStore: ResumeVariantsStoreFacade = Object.assign(
  useResumeVariantsStoreImpl,
  {
    getState: () => projectResumeState(useVariantsStore.getState()),
    getInitialState: () =>
      projectResumeState(useVariantsStore.getInitialState()),
    setState: ((partial) => {
      if (typeof partial === "function") {
        useVariantsStore.setState((state) =>
          partial(projectResumeState(state)),
        );
      } else {
        useVariantsStore.setState(partial);
      }
    }) as ResumeVariantsSetState,
    subscribe: (
      listener: (
        state: ResumeVariantsState,
        prevState: ResumeVariantsState,
      ) => void,
    ) =>
      useVariantsStore.subscribe((state, prevState) =>
        listener(projectResumeState(state), projectResumeState(prevState)),
      ),
  },
);
