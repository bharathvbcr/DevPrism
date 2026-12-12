import { describe, it, expect, vi, beforeEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { deriveOwner, useVariantsStore } from "@/stores/variants-store";
import { useResumeVariantsStore } from "@/stores/resume-variants-store";
import { documentBufferRegistry } from "@/stores/document-buffer-registry";
import { useDocumentStore } from "@/stores/document-store";
import { useEditorTabsStore } from "@/stores/editor-tabs-store";
import { useSpacesStore } from "@/stores/spaces-store";
import type { VariantInfo } from "@/lib/tauri/variants";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

describe("deriveOwner", () => {
  it("treats a plain unix project path as the master", () => {
    expect(deriveOwner("/home/u/Documents/DevPrism/Resume")).toEqual({
      owner: "/home/u/Documents/DevPrism/Resume",
      activeVariantId: null,
    });
  });

  it("treats a plain windows project path as the master", () => {
    expect(deriveOwner("C:\\Users\\u\\Documents\\DevPrism\\Resume")).toEqual({
      owner: "C:\\Users\\u\\Documents\\DevPrism\\Resume",
      activeVariantId: null,
    });
  });

  it("strips a unix variant suffix back to the owner", () => {
    expect(
      deriveOwner("/home/u/Documents/DevPrism/Resume/.prism/variants/acme-pm"),
    ).toEqual({
      owner: "/home/u/Documents/DevPrism/Resume",
      activeVariantId: "acme-pm",
    });
  });

  it("strips a windows variant suffix back to the owner", () => {
    expect(
      deriveOwner(
        "C:\\Users\\u\\Documents\\DevPrism\\Resume\\.prism\\variants\\acme-pm",
      ),
    ).toEqual({
      owner: "C:\\Users\\u\\Documents\\DevPrism\\Resume",
      activeVariantId: "acme-pm",
    });
  });

  it("normalizes a trailing separator", () => {
    expect(deriveOwner("/home/u/Resume/.prism/variants/acme-pm/")).toEqual({
      owner: "/home/u/Resume",
      activeVariantId: "acme-pm",
    });
  });

  it("does not treat a project that merely contains 'variants' as a variant", () => {
    expect(deriveOwner("/home/u/my-variants-project")).toEqual({
      owner: "/home/u/my-variants-project",
      activeVariantId: null,
    });
    // `variants` not directly under `.prism` → still the master.
    expect(deriveOwner("/home/u/Resume/variants/foo")).toEqual({
      owner: "/home/u/Resume/variants/foo",
      activeVariantId: null,
    });
  });
});

describe("useVariantsStore.switchTo", () => {
  it("ignores a second switch while one is already in flight", async () => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const openProjectMock = vi.fn(() => openGate);
    useDocumentStore.setState({ openProject: openProjectMock });

    useVariantsStore.setState({
      ownerRoot: "/owner",
      activeVariantId: null,
      variants: [
        {
          id: "v1",
          name: "V1",
          status: "draft",
          jd: "",
          createdAt: 1,
          path: "/owner/.prism/variants/v1",
        },
        {
          id: "v2",
          name: "V2",
          status: "draft",
          jd: "",
          createdAt: 2,
          path: "/owner/.prism/variants/v2",
        },
      ],
      loading: false,
      switching: false,
    });

    const first = useVariantsStore.getState().switchTo("v1");
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(useVariantsStore.getState().switching).toBe(true);
    expect(openProjectMock).toHaveBeenCalledTimes(1);

    const second = useVariantsStore.getState().switchTo("v2");
    await second;
    // The overlapping switch was a no-op.
    expect(openProjectMock).toHaveBeenCalledTimes(1);
    expect(useVariantsStore.getState().switching).toBe(true);

    releaseOpen();
    await first;
    expect(useVariantsStore.getState().activeVariantId).toBe("v1");
    expect(useVariantsStore.getState().switching).toBe(false);
  });

  it("resets editor tabs only when resetTabs is true, and useResumeVariantsStore defaults resetTabs to true", async () => {
    useEditorTabsStore.getState().resetTabs();
    useEditorTabsStore
      .getState()
      .openTab({ id: "old.typ", path: "old.typ", title: "old.typ" });

    useDocumentStore.setState({
      saveAllFiles: vi.fn(async () => {}),
      openProject: vi.fn(async (target: string) => {
        documentBufferRegistry.loadBuffer(`${target}/main.typ`, "= Main");
        useDocumentStore.setState({
          projectRoot: target,
          files: [
            {
              id: `${target}/main.typ`,
              name: "main.typ",
              relativePath: "main.typ",
              absolutePath: `${target}/main.typ`,
              type: "typst",
            },
          ],
          activeFileId: `${target}/main.typ`,
        });
      }),
      setActiveFile: vi.fn(),
    });

    const variants: VariantInfo[] = [
      {
        id: "v1",
        name: "V1",
        status: "draft",
        jd: "",
        createdAt: 1,
        path: "/owner/.prism/variants/v1",
      },
      {
        id: "v2",
        name: "V2",
        status: "draft",
        jd: "",
        createdAt: 2,
        path: "/owner/.prism/variants/v2",
      },
    ];

    useVariantsStore.setState({
      ownerRoot: "/owner",
      activeVariantId: null,
      variants,
      selectedVariant: null,
      loading: false,
      switching: false,
    });

    // Default useVariantsStore.switchTo preserves existing editor tabs.
    await useVariantsStore.getState().switchTo("v1");
    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "old.typ",
    ]);

    // useResumeVariantsStore.switchTo defaults to { resetTabs: true }.
    await useResumeVariantsStore.getState().switchTo("v2");
    expect(useEditorTabsStore.getState().tabs.map((t) => t.id)).toEqual([
      "/owner/.prism/variants/v2/main.typ",
    ]);
    expect(useVariantsStore.getState().activeVariantId).toBe("v2");
    expect(useResumeVariantsStore.getState().activeVariantId).toBe("v2");
  });
});

describe("shared cache coherence between useVariantsStore and useResumeVariantsStore", () => {
  const invokeMock = vi.mocked(invoke);

  beforeEach(() => {
    invokeMock.mockReset();
    useEditorTabsStore.getState().resetTabs();
    useDocumentStore.setState({
      saveAllFiles: vi.fn(async () => {}),
      openProject: vi.fn(async () => {}),
      files: [],
      activeFileId: "",
      setActiveFile: vi.fn(),
    });
    useSpacesStore.setState({
      spaceForProject: vi.fn(() => null),
      assignProject: vi.fn(),
    });
    useVariantsStore.setState({
      ownerRoot: "/owner",
      activeVariantId: null,
      variants: [],
      selectedVariant: null,
      loading: false,
      switching: false,
    });
  });

  it("shares create, update, and remove mutations across both store hooks", async () => {
    const created: VariantInfo = {
      id: "acme-staff",
      name: "Acme Staff",
      status: "draft",
      jd: "Build distributed systems",
      createdAt: 100,
      path: "/owner/.prism/variants/acme-staff",
    };
    const updated: VariantInfo = {
      ...created,
      status: "applied",
      company: "Acme",
    };

    const assignProject = vi.fn();
    useSpacesStore.setState({
      spaceForProject: vi.fn(() => ({
        id: "space-resume",
        name: "Resumes",
        kind: "resume",
      })) as unknown as ReturnType<
        typeof useSpacesStore.getState
      >["spaceForProject"],
      assignProject,
    });

    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "variant_create") return created;
      if (cmd === "variant_update") return updated;
      if (cmd === "variant_delete") return undefined;
      throw new Error(`Unexpected command: ${cmd}`);
    });

    // Create via useVariantsStore -> immediately visible in useResumeVariantsStore
    await useVariantsStore.getState().create("Acme Staff", created.jd, "draft");
    expect(invokeMock).toHaveBeenCalledWith(
      "variant_create",
      expect.objectContaining({ projectRoot: "/owner", name: "Acme Staff" }),
    );
    expect(assignProject).toHaveBeenCalledWith(created.path, "space-resume");
    expect(useResumeVariantsStore.getState().variants).toEqual([created]);
    expect(useResumeVariantsStore.getState().activeVariantId).toBe(
      "acme-staff",
    );

    // Update via useResumeVariantsStore -> immediately visible in useVariantsStore
    await useResumeVariantsStore
      .getState()
      .update("acme-staff", { status: "applied", company: "Acme" });
    expect(invokeMock).toHaveBeenCalledWith(
      "variant_update",
      expect.objectContaining({
        projectRoot: "/owner",
        variantId: "acme-staff",
        status: "applied",
        company: "Acme",
      }),
    );
    expect(useVariantsStore.getState().variants).toEqual([updated]);
    expect(useVariantsStore.getState().selectedVariant).toEqual(updated);

    // Remove via useVariantsStore -> immediately removed in useResumeVariantsStore
    await useVariantsStore.getState().remove("acme-staff");
    expect(invokeMock).toHaveBeenCalledWith("variant_delete", {
      projectRoot: "/owner",
      variantId: "acme-staff",
    });
    expect(useResumeVariantsStore.getState().variants).toEqual([]);
    expect(useResumeVariantsStore.getState().activeVariantId).toBeNull();
  });

  it("ignores stale sync responses when ownerRoot changes mid-flight", async () => {
    let resolveFirst!: (v: VariantInfo[]) => void;
    const firstList = new Promise<VariantInfo[]>((resolve) => {
      resolveFirst = resolve;
    });
    const secondVariant: VariantInfo = {
      id: "new-owner-v1",
      name: "New Owner V1",
      status: "draft",
      jd: "",
      createdAt: 200,
      path: "/owner-b/.prism/variants/new-owner-v1",
    };

    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd === "variant_list") {
        const root = (args as { projectRoot: string }).projectRoot;
        return root === "/owner-a" ? firstList : [secondVariant];
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });

    const firstSync = useVariantsStore.getState().sync("/owner-a");
    await useResumeVariantsStore.getState().sync("/owner-b");

    resolveFirst([
      {
        id: "stale-v1",
        name: "Stale",
        status: "draft",
        jd: "",
        createdAt: 1,
        path: "/owner-a/.prism/variants/stale-v1",
      },
    ]);
    await firstSync;

    expect(useVariantsStore.getState().ownerRoot).toBe("/owner-b");
    expect(useVariantsStore.getState().variants).toEqual([secondVariant]);
    expect(useResumeVariantsStore.getState().variants).toEqual([secondVariant]);
  });
});
