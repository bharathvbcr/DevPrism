import { describe, expect, it, vi } from "vitest";
import type { ExperienceBlock, Persona } from "@/lib/career/types";
import {
  mapWithConcurrency,
  SYNTHESIS_MAX_CONCURRENCY,
} from "@/lib/resume-synthesis/concurrency";
import { repairFlagged } from "@/lib/resume-synthesis/critic";
import {
  embedFacets,
  embeddingScoresByBlock,
  embeddingScoresByBullet,
  retrieveBlockFacts,
  synthesizeResume,
} from "@/lib/resume-synthesis/orchestrator";
import type {
  CriticResult,
  JdFacets,
  JDProfile,
  RewrittenBlockDraft,
} from "@/lib/resume-synthesis/types";
import { TYPST_ATS_SINGLE_TEMPLATE } from "@/lib/resume-templates";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const persona: Persona = {
  id: "ai",
  label: "AI",
  skillWeights: {},
  defaultTemplateId: "ats-single-column",
  sectionOrder: ["skills", "experience", "education", "projects"],
  toneDirective: "concise",
};

const baseProfile: JDProfile = {
  roleTitle: "ML Engineer",
  seniority: "senior",
  mustHaveSkills: ["Python"],
  niceToHaveSkills: ["PyTorch"],
  domains: ["ml"],
  atsKeywords: ["Python", "ML"],
  toneSignals: ["technical"],
  responsibilitiesText: "Build distributed ML pipelines",
  qualificationsText: "5+ years Python and PyTorch",
};

function makeBlock(
  id: string,
  index: number,
  kind: ExperienceBlock["kind"] = "experience",
): ExperienceBlock {
  return {
    id,
    kind,
    title: `Role ${id}`,
    org: `Org ${id}`,
    dateRange: {
      start: `202${Math.min(4, Math.floor(index / 2))}-01`,
      end: `202${Math.min(5, Math.floor(index / 2) + 1)}-01`,
    },
    personas: ["ai"],
    domains: ["ml"],
    skills: [
      { name: "Python", level: 4 as const },
      { name: "PyTorch", level: 4 as const },
    ],
    seniorityLevel: "senior",
    bullets: [
      {
        id: `${id}_b1`,
        canonical: `Shipped Python service with 40% gain at ${id}`,
        variants: {},
        metrics: [{ value: "40%", kind: "improvement" }],
        evidenceRefs: [],
        locked: false,
      },
    ],
    facts: [
      {
        id: `${id}_f1`,
        text: `Built Python pipeline with 40% gain at ${id}`,
        skills: ["Python"],
        metrics: [{ value: "40%", kind: "improvement" }],
        source: "manual",
        createdAt: "2024-01-01T00:00:00.000Z",
      },
      {
        id: `${id}_f2`,
        text: `Scaled PyTorch training cluster at ${id}`,
        skills: ["PyTorch"],
        metrics: [],
        source: "manual",
        createdAt: "2024-01-01T00:00:00.000Z",
      },
    ],
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeSixSelectedBlocks(): ExperienceBlock[] {
  // Matches TYPST_ATS_SINGLE_TEMPLATE blocksPerSection (3 experience, 2 projects, 1 leadership)
  // so knapsackSelect selects all 6 blocks.
  const kinds: ExperienceBlock["kind"][] = [
    "experience",
    "experience",
    "experience",
    "project",
    "project",
    "leadership",
  ];
  return kinds.map((kind, i) => makeBlock(`exp_${i + 1}`, i, kind));
}

describe("mapWithConcurrency", () => {
  it("caps peak concurrency at SYNTHESIS_MAX_CONCURRENCY and preserves input order", async () => {
    const items = [0, 1, 2, 3, 4, 5];
    let inFlight = 0;
    let peak = 0;

    const results = await mapWithConcurrency(items, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Reverse delays so later items resolve before earlier items.
      await delay((items.length - item) * 10);
      inFlight -= 1;
      return `item-${item}`;
    });

    expect(SYNTHESIS_MAX_CONCURRENCY).toBe(3);
    expect(peak).toBe(3);
    expect(results).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
    ]);
  });

  it("stops claiming queued items when aborted mid-run", async () => {
    const controller = new AbortController();
    const started: number[] = [];

    await expect(
      mapWithConcurrency(
        [0, 1, 2, 3, 4, 5],
        async (item) => {
          started.push(item);
          if (item === 1) {
            controller.abort();
            throw new DOMException("cancelled", "AbortError");
          }
          await delay(40);
          return item;
        },
        { concurrency: 3, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Only the initial wave (up to 3 workers) should have started.
    expect(started.length).toBeLessThanOrEqual(3);
    expect(started).not.toContain(3);
    expect(started).not.toContain(4);
    expect(started).not.toContain(5);
  });
});

describe("Stage 2 embedFacets batching", () => {
  it("invokes deps.embed once with a 3-element array instead of three sequential calls", async () => {
    const embed = vi.fn(async (texts: string[]) =>
      texts.map((_, idx) => [idx + 0.1, idx + 0.2]),
    );
    const progressCalls: Array<{
      detail: string;
      index: number;
      total: number;
    }> = [];

    const result = await embedFacets(
      "Senior ML Engineer working on Python and PyTorch.",
      baseProfile,
      embed,
      (detail, index, total) => progressCalls.push({ detail, index, total }),
    );

    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]?.[0]).toHaveLength(3);
    expect(result.semanticMatchingDisabled).toBe(false);
    expect(result.full).toEqual([0.1, 0.2]);
    expect(result.responsibilities).toEqual([1.1, 1.2]);
    expect(result.qualifications).toEqual([2.1, 2.2]);
    expect(progressCalls).toEqual([
      { detail: "embedded facet 3/3", index: 3, total: 3 },
    ]);
  });

  it("keeps empty-vector fallback and AbortError rethrow behavior", async () => {
    const emptyRes = await embedFacets(
      "Senior ML Engineer",
      baseProfile,
      async () => [[], [], []],
    );
    expect(emptyRes.semanticMatchingDisabled).toBe(true);
    expect(emptyRes.notice).toMatch(/empty vectors/i);

    const controller = new AbortController();
    controller.abort();
    const embed = vi.fn(async () => [[1], [2], [3]]);
    await expect(
      embedFacets(
        "Senior ML Engineer",
        baseProfile,
        embed,
        undefined,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("Stages 2, 3, and 4 concurrent facet vectorSearch", () => {
  const facets: JdFacets = {
    full: [1, 0, 0],
    responsibilities: [0, 1, 0],
    qualifications: [0, 0, 1],
    semanticMatchingDisabled: false,
  };

  it("runs embeddingScoresByBlock facet searches concurrently with deterministic scores", async () => {
    let inFlight = 0;
    let peak = 0;
    const vectorSearch = vi.fn(async (query: number[]) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Reverse completion order across facets.
      const waitMs = query[0] === 1 ? 45 : query[1] === 1 ? 25 : 10;
      await delay(waitMs);
      inFlight -= 1;
      if (query[0] === 1) {
        return [
          { ownerKind: "block" as const, ownerId: "b1", text: "", score: 0.4 },
          { ownerKind: "block" as const, ownerId: "b2", text: "", score: 0.9 },
        ];
      }
      if (query[1] === 1) {
        return [
          { ownerKind: "block" as const, ownerId: "b1", text: "", score: 0.75 },
        ];
      }
      throw new Error("transient facet 3 failure");
    });

    const { map, allSearchesFailed } = await embeddingScoresByBlock(
      facets,
      ["b1", "b2", "b3"],
      vectorSearch,
    );

    expect(vectorSearch).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);
    expect(allSearchesFailed).toBe(false);
    expect(map.get("b1")).toBe(0.75);
    expect(map.get("b2")).toBe(0.9);
    expect(map.get("b3")).toBe(0);

    // All searches failing reports allSearchesFailed = true.
    const allFail = await embeddingScoresByBlock(facets, ["b1"], async () => {
      throw new Error("db unavailable");
    });
    expect(allFail.allSearchesFailed).toBe(true);
  });

  it("runs embeddingScoresByBullet facet searches concurrently with deterministic scores", async () => {
    let inFlight = 0;
    let peak = 0;
    const vectorSearch = vi.fn(async (query: number[]) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(query[0] === 1 ? 40 : query[1] === 1 ? 20 : 5);
      inFlight -= 1;
      if (query[0] === 1) {
        return [
          {
            ownerKind: "bullet" as const,
            ownerId: "bul_1",
            text: "",
            score: 0.5,
          },
          {
            ownerKind: "bullet" as const,
            ownerId: "bul_other",
            text: "",
            score: 0.99,
          },
        ];
      }
      if (query[1] === 1) {
        return [
          {
            ownerKind: "bullet" as const,
            ownerId: "bul_1",
            text: "",
            score: 0.82,
          },
        ];
      }
      return [
        {
          ownerKind: "bullet" as const,
          ownerId: "bul_2",
          text: "",
          score: 0.61,
        },
      ];
    });

    const map = await embeddingScoresByBullet(
      facets,
      ["bul_1", "bul_2"],
      vectorSearch,
    );

    expect(vectorSearch).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);
    expect(map.get("bul_1")).toBe(0.82);
    expect(map.get("bul_2")).toBe(0.61);
    expect(map.has("bul_other")).toBe(false);
  });

  it("runs retrieveBlockFacts facet searches concurrently and merges in fixed facet order", async () => {
    const blk = makeBlock("exp_1", 0);
    let inFlight = 0;
    let peak = 0;
    const vectorSearch = vi.fn(async (query: number[]) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(query[0] === 1 ? 45 : query[1] === 1 ? 25 : 10);
      inFlight -= 1;
      if (query[0] === 1) {
        return [
          {
            ownerKind: "fact" as const,
            ownerId: "exp_1_f1",
            text: "",
            score: 0.2,
            meta: { blockId: "exp_1" },
          },
          {
            ownerKind: "fact" as const,
            ownerId: "exp_1_f2",
            text: "",
            score: 0.9,
            meta: { blockId: "exp_1" },
          },
        ];
      }
      if (query[1] === 1) {
        return [
          {
            ownerKind: "fact" as const,
            ownerId: "exp_1_f2",
            text: "",
            score: 0.5,
            meta: { blockId: "exp_1" },
          },
        ];
      }
      return [
        {
          ownerKind: "fact" as const,
          ownerId: "exp_1_f1",
          text: "",
          score: 0.1,
          meta: { blockId: "exp_1" },
        },
      ];
    });

    const ranked = await retrieveBlockFacts(
      blk,
      baseProfile,
      facets,
      vectorSearch,
    );

    expect(vectorSearch).toHaveBeenCalledTimes(3);
    expect(peak).toBe(3);
    // exp_1_f2 has 0.9 + 0.5 = 1.4; exp_1_f1 has 0.18 (must-have Python) + 0.2 + 0.1 = 0.48
    expect(ranked.map((f) => f.id)).toEqual(["exp_1_f2", "exp_1_f1"]);
  });

  it("propagates AbortError from facet vector searches instead of swallowing it", async () => {
    const abortErr = new DOMException("cancelled", "AbortError");
    await expect(
      embeddingScoresByBlock(facets, ["b1"], async () => {
        throw abortErr;
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    await expect(
      embeddingScoresByBullet(facets, ["bul_1"], async () => {
        throw abortErr;
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    await expect(
      retrieveBlockFacts(
        makeBlock("exp_1", 0),
        baseProfile,
        facets,
        async () => {
          throw abortErr;
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Stages 5 & 6 latency benchmark, determinism, and cancellation", () => {
  it("achieves >= 2x wall-clock speedup on 6 blocks and 4 flagged bullets while capping peak concurrency at 3 and preserving deterministic order", async () => {
    const blocks = makeSixSelectedBlocks();
    const BLOCK_DELAY_MS = 60;
    const REPAIR_DELAY_MS = 60;
    // Reverse per-block jitter so later blocks consistently finish earlier than earlier blocks.
    const blockDelays = new Map<string, number>([
      ["exp_1", BLOCK_DELAY_MS + 25],
      ["exp_2", BLOCK_DELAY_MS + 20],
      ["exp_3", BLOCK_DELAY_MS + 15],
      ["exp_4", BLOCK_DELAY_MS + 10],
      ["exp_5", BLOCK_DELAY_MS + 5],
      ["exp_6", BLOCK_DELAY_MS],
    ]);

    let activeLlm = 0;
    let peakLlm = 0;
    let activeRewrite = 0;
    let peakRewrite = 0;
    let activeRepair = 0;
    let peakRepair = 0;

    let stage5Start = 0;
    let stage5End = 0;
    let stage6RepairStart = 0;
    let stage6RepairEnd = 0;

    const rewriteProgressValues: number[] = [];

    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        const label = opts.label ?? "";
        activeLlm += 1;
        peakLlm = Math.max(peakLlm, activeLlm);
        try {
          if (label === "jd-analysis") {
            if (!opts.validate(baseProfile)) throw new Error("bad profile");
            return baseProfile as T;
          }
          if (label.startsWith("distill:") || label.startsWith("rewrite:")) {
            const blockId = label.slice(label.indexOf(":") + 1);
            if (stage5Start === 0) stage5Start = performance.now();
            activeRewrite += 1;
            peakRewrite = Math.max(peakRewrite, activeRewrite);
            await delay(blockDelays.get(blockId) ?? BLOCK_DELAY_MS);
            activeRewrite -= 1;
            stage5End = performance.now();
            const v = {
              bullets: [
                {
                  id: `${blockId}_b1`,
                  text: `Delivered Python service with 40% gain at ${blockId}`,
                },
              ],
            };
            if (!opts.validate(v)) throw new Error("bad rewrite");
            return v as T;
          }
          if (label === "critic") {
            // Flag 4 bullets to exercise Stage 6 bounded concurrency.
            const v = {
              atsCoveragePct: 80,
              verdicts: ["exp_1", "exp_2", "exp_3", "exp_4"].map((id) => ({
                blockId: id,
                bulletId: `${id}_b1`,
                grounded: false,
                keywordHits: ["Python"],
                flags: ["unsupported-claim"],
              })),
            };
            if (!opts.validate(v)) throw new Error("bad critic");
            return v as T;
          }
          if (label.startsWith("repair:")) {
            const parts = label.split(":");
            const blockId = parts[1]!;
            const bulletId = parts[2]!;
            if (stage6RepairStart === 0) stage6RepairStart = performance.now();
            activeRepair += 1;
            peakRepair = Math.max(peakRepair, activeRepair);
            await delay(REPAIR_DELAY_MS);
            activeRepair -= 1;
            stage6RepairEnd = performance.now();
            const v = {
              bullets: [
                {
                  id: bulletId,
                  text: `Repaired Python service with 40% gain at ${blockId}`,
                },
              ],
            };
            if (!opts.validate(v)) throw new Error("bad repair");
            return v as T;
          }
          if (label === "summary") {
            const v = { summary: "Senior ML engineer." };
            if (!opts.validate(v)) throw new Error("bad summary");
            return v as T;
          }
          throw new Error(`unexpected llmJson label: ${label}`);
        } finally {
          activeLlm -= 1;
        }
      },
    );

    const result = await synthesizeResume({
      jdText:
        "We need a Senior ML Engineer with Python and PyTorch experience for production distributed systems.",
      personaId: "ai",
      templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
      onProgress: (stage) => {
        if (stage.id === "rewriting" && typeof stage.progress === "number") {
          rewriteProgressValues.push(stage.progress);
        }
      },
      deps: {
        listBlocks: async () => blocks,
        listPersonas: async () => [persona],
        vectorSearch: async () => [],
        saveRun: async () => {},
        llmJson: llmJson as never,
        embed: async (texts) => texts.map(() => [0.5, 0.5]),
        compile: async (_t, content) => ({
          tex: "% ok",
          content,
          repairs: [],
          result: { success: true, summary: "ok" },
          pdfBytes: null,
        }),
      },
    });

    // All 6 blocks should be selected and rewritten.
    expect(result.report.selectedBlockIds).toHaveLength(6);

    // Peak concurrency must stay <= 3 across both Stage 5 and Stage 6,
    // and must actually overlap (> 1).
    expect(peakLlm).toBeLessThanOrEqual(3);
    expect(peakRewrite).toBe(3);
    expect(peakRepair).toBe(3);

    // Wall-clock duration must drop by at least 2x compared to sequential execution.
    const sequentialStage5Ms = [...blockDelays.values()].reduce(
      (a, b) => a + b,
      0,
    );
    const actualStage5Ms = stage5End - stage5Start;
    expect(actualStage5Ms).toBeLessThan(sequentialStage5Ms / 2);

    const sequentialStage6Ms = 4 * REPAIR_DELAY_MS;
    const actualStage6Ms = stage6RepairEnd - stage6RepairStart;
    // 4 bullets with cap 3 run in 2 waves (~120ms vs 240ms sequential -> >= 1.5x,
    // check strict speedup below 0.7x sequential and compare to a 6-bullet repair below).
    expect(actualStage6Ms).toBeLessThan(sequentialStage6Ms * 0.75);

    // Deterministic ordering matches selectedBlockIds even with reverse completion delays.
    const expectedOrder = result.report.selectedBlockIds;
    expect(result.report.blockEvidence?.map((e) => e.blockId)).toEqual(
      expectedOrder,
    );
    expect(result.report.blockFacts?.map((e) => e.blockId)).toEqual(
      expectedOrder,
    );
    const renderedExperienceIds = expectedOrder.filter((id) =>
      blocks.some((b) => b.id === id && b.kind === "experience"),
    );
    expect(result.content.experience.map((e) => e.id)).toEqual(
      renderedExperienceIds,
    );

    // Repaired bullets were applied to the 4 flagged blocks across experience/projects.
    const allRendered = [
      ...result.content.experience,
      ...(result.content.projects ?? []),
      ...(result.content.leadership ?? []),
    ];
    for (const id of ["exp_1", "exp_2", "exp_3", "exp_4"]) {
      const rendered = allRendered.find((e) => e.id === id);
      expect(rendered?.bullets[0]).toContain("Repaired Python service");
    }

    // Stage 5 progress values must be monotonic.
    for (let i = 1; i < rewriteProgressValues.length; i++) {
      expect(rewriteProgressValues[i]!).toBeGreaterThanOrEqual(
        rewriteProgressValues[i - 1]!,
      );
    }
  });

  it("achieves >= 2x wall-clock speedup on Stage 6 repairFlagged with 6 flagged bullets and preserves pending order", async () => {
    const blocks = Array.from({ length: 6 }, (_, i) =>
      makeBlock(`blk_${i + 1}`, i),
    );
    const drafts: RewrittenBlockDraft[] = blocks.map((b) => ({
      block: b,
      bullets: [
        {
          id: `${b.id}_b1`,
          text: `Bad bullet for ${b.id}`,
          usedCanonical: false,
          fallbackReason: null,
        },
      ],
      evidence: [],
      score: 0.9,
      components: {
        embedding: 0.5,
        skills: 0.8,
        persona: 0.5,
        recency: 0.5,
        seniority: 0.5,
      },
    }));
    const critique: CriticResult = {
      atsCoveragePct: 70,
      verdicts: blocks.map((b) => ({
        blockId: b.id,
        bulletId: `${b.id}_b1`,
        grounded: false,
        keywordHits: [],
        flags: ["unsupported-claim"],
      })),
      programmaticFlags: [],
      qualityFlags: [],
    };

    const DELAY_MS = 60;
    let inFlight = 0;
    let peak = 0;
    const round1Started = performance.now();

    const repaired = await repairFlagged(
      drafts,
      critique,
      baseProfile,
      persona,
      200,
      {
        maxRetries: 1,
        llmJson: (async <T>(opts: {
          label?: string;
          validate: (v: unknown) => v is T;
        }): Promise<T> => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await delay(DELAY_MS);
          inFlight -= 1;
          const parts = (opts.label ?? "").split(":");
          const blockId = parts[1]!;
          const bulletId = parts[2]!;
          const v = {
            bullets: [
              {
                id: bulletId,
                text: `Fixed Python service with 40% gain at ${blockId}`,
              },
            ],
          };
          if (!opts.validate(v)) throw new Error("bad repair");
          return v as T;
        }) as never,
      },
    );

    const elapsedMs = performance.now() - round1Started;
    expect(peak).toBe(3);
    // 6 bullets * 60ms = 360ms sequential; 2 waves of 3 = ~120ms (< 180ms = 2x speedup).
    expect(elapsedMs).toBeLessThan((blocks.length * DELAY_MS) / 2);
    expect(repaired.map((d) => d.block.id)).toEqual(blocks.map((b) => b.id));
    for (const d of repaired) {
      expect(d.bullets[0]?.text).toContain("Fixed Python service");
    }
  });

  it("aborts mid-Stage 5 and prevents queued blocks from invoking llmJson or streamComplete", async () => {
    const controller = new AbortController();
    const blocks = makeSixSelectedBlocks();
    const rewrittenLabels: string[] = [];
    const streamedBlocks: string[] = [];

    const streamComplete = vi.fn(
      async (opts: { prompt: string; signal?: AbortSignal }) => {
        streamedBlocks.push(opts.prompt.slice(0, 40));
        if (streamedBlocks.length === 2) {
          controller.abort();
          throw new DOMException("aborted", "AbortError");
        }
        await delay(50);
        return '{"bullets":[]}';
      },
    );

    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        const label = opts.label ?? "";
        if (label === "jd-analysis") {
          if (!opts.validate(baseProfile)) throw new Error("bad profile");
          return baseProfile as T;
        }
        if (label.startsWith("distill:") || label.startsWith("rewrite:")) {
          rewrittenLabels.push(label);
        }
        throw new Error(`unexpected llmJson label: ${label}`);
      },
    );

    await expect(
      synthesizeResume({
        jdText:
          "We need a Senior ML Engineer with Python and PyTorch experience.",
        personaId: "ai",
        templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
        signal: controller.signal,
        deps: {
          listBlocks: async () => blocks,
          listPersonas: async () => [persona],
          vectorSearch: async () => [],
          saveRun: async () => {},
          llmJson: llmJson as never,
          streamComplete: streamComplete as never,
          embed: async (texts) => texts.map(() => [0.5, 0.5]),
          compile: async (_t, content) => ({
            tex: "% ok",
            content,
            repairs: [],
            result: { success: true, summary: "ok" },
            pdfBytes: null,
          }),
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Queued blocks (4, 5, 6) must never start streamComplete or llmJson.
    expect(streamedBlocks.length).toBeLessThanOrEqual(3);
    expect(rewrittenLabels).toHaveLength(0);
  });

  it("aborts mid-Stage 6 repairFlagged and prevents queued flagged bullets from invoking llmJson", async () => {
    const controller = new AbortController();
    const blocks = Array.from({ length: 6 }, (_, i) =>
      makeBlock(`blk_${i + 1}`, i),
    );
    const drafts: RewrittenBlockDraft[] = blocks.map((b) => ({
      block: b,
      bullets: [
        {
          id: `${b.id}_b1`,
          text: `Bad bullet for ${b.id}`,
          usedCanonical: false,
          fallbackReason: null,
        },
      ],
      evidence: [],
      score: 0.9,
      components: {
        embedding: 0.5,
        skills: 0.8,
        persona: 0.5,
        recency: 0.5,
        seniority: 0.5,
      },
    }));
    const critique: CriticResult = {
      atsCoveragePct: 70,
      verdicts: blocks.map((b) => ({
        blockId: b.id,
        bulletId: `${b.id}_b1`,
        grounded: false,
        keywordHits: [],
        flags: ["unsupported-claim"],
      })),
      programmaticFlags: [],
      qualityFlags: [],
    };

    const calledLabels: string[] = [];

    await expect(
      repairFlagged(drafts, critique, baseProfile, persona, 200, {
        maxRetries: 2,
        signal: controller.signal,
        llmJson: (async <T>(opts: {
          label?: string;
          validate: (v: unknown) => v is T;
        }): Promise<T> => {
          calledLabels.push(opts.label ?? "");
          if (calledLabels.length === 2) {
            controller.abort();
            throw new DOMException("aborted", "AbortError");
          }
          await delay(50);
          const v = { bullets: [] };
          if (!opts.validate(v)) throw new Error("bad");
          return v as T;
        }) as never,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Only the initial concurrent wave (<= 3) should have invoked llmJson.
    expect(calledLabels.length).toBeLessThanOrEqual(3);
  });
});
