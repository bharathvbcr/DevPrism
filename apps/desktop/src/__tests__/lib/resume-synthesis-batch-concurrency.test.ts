import { describe, expect, it, vi } from "vitest";
import { AI_MAX_CONCURRENCY } from "@/lib/ai-assist";
import type { ExperienceBlock, Persona } from "@/lib/career/types";
import { repairFlagged } from "@/lib/resume-synthesis/critic";
import { synthesizeResume } from "@/lib/resume-synthesis/orchestrator";
import type {
  CriticResult,
  JDProfile,
  RewrittenBlockDraft,
} from "@/lib/resume-synthesis/types";
import { TYPST_ATS_SINGLE_TEMPLATE } from "@/lib/resume-templates";

const persona: Persona = {
  id: "ai",
  label: "AI",
  skillWeights: {},
  defaultTemplateId: "typst-ats-single-column",
  sectionOrder: ["skills", "experience", "education", "projects"],
  toneDirective: "concise",
};

const profile: JDProfile = {
  roleTitle: "Senior ML Engineer",
  seniority: "senior",
  mustHaveSkills: ["Python"],
  niceToHaveSkills: ["PyTorch"],
  domains: ["ml"],
  atsKeywords: ["Python", "ML"],
  toneSignals: ["technical"],
  responsibilitiesText: "Build distributed ML models",
  qualificationsText: "Python and PyTorch required",
};

function makeBlock(
  id: string,
  skills: string[],
  factCount = 2,
  kind: ExperienceBlock["kind"] = "experience",
): ExperienceBlock {
  return {
    id,
    kind,
    title: `Engineer ${id}`,
    org: `Org ${id}`,
    dateRange: { start: "2022-01", end: "2024-06" },
    personas: ["ai"],
    domains: ["ml"],
    skills: skills.map((name) => ({ name, level: 4 as const })),
    seniorityLevel: "senior",
    bullets: [
      {
        id: `${id}_b1`,
        canonical: `Shipped Python pipeline with 40% gain at ${id}`,
        variants: {},
        metrics: [{ value: "40%", kind: "improvement" }],
        evidenceRefs: [],
        locked: false,
      },
      {
        id: `${id}_b2`,
        canonical: `Reduced inference latency by 30% at ${id}`,
        variants: {},
        metrics: [{ value: "30%", kind: "improvement" }],
        evidenceRefs: [],
        locked: false,
      },
    ],
    facts: Array.from({ length: factCount }, (_, idx) => ({
      id: `${id}_f${idx + 1}`,
      text: `Delivered Python service #${idx + 1} with 40% gain at ${id}`,
      skills: ["Python"],
      metrics: [{ value: "40%", kind: "improvement" }],
      source: "manual" as const,
      createdAt: "2024-01-01T00:00:00.000Z",
    })),
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeStandardLlm(
  onRewrite?: (blockId: string, signal?: AbortSignal) => Promise<void> | void,
) {
  return vi.fn(
    async <T>(opts: {
      label?: string;
      signal?: AbortSignal;
      validate: (v: unknown) => v is T;
    }): Promise<T> => {
      const label = opts.label ?? "";
      if (label === "jd-analysis") {
        if (!opts.validate(profile)) throw new Error("bad profile");
        return profile as T;
      }
      if (label.startsWith("distill:") || label.startsWith("rewrite:")) {
        const blockId = label.slice(label.indexOf(":") + 1);
        await onRewrite?.(blockId, opts.signal);
        const v = {
          bullets: [
            {
              id: `${blockId}_b1`,
              text: `Delivered Python systems with 40% gain for ${blockId}`,
              sourceBulletId: `${blockId}_b1`,
            },
            {
              id: `${blockId}_b2`,
              text: `Cut inference latency by 30% for ${blockId}`,
              sourceBulletId: `${blockId}_b2`,
            },
          ],
        };
        if (!opts.validate(v)) throw new Error("bad rewrite");
        return v as T;
      }
      if (label === "critic") {
        const v = { atsCoveragePct: 90, verdicts: [] };
        if (!opts.validate(v)) throw new Error("bad critic");
        return v as T;
      }
      if (label === "summary") {
        const v = {
          summary: "Senior ML engineer shipping production systems.",
        };
        if (!opts.validate(v)) throw new Error("bad summary");
        return v as T;
      }
      throw new Error(`unexpected llmJson label: ${label}`);
    },
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Synthesis cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Synthesis cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

describe("batch facet embedding and vector search across stages 2–4", () => {
  it("batches embedFacets into 1 embed call and invokes vectorSearchBatch once per stage (block, bullet, fact)", async () => {
    const blocks = [
      makeBlock("exp_1", ["Python", "PyTorch"], 3),
      makeBlock("exp_2", ["Python", "Go"], 3),
      makeBlock("exp_3", ["Python", "Rust"], 3),
    ];

    const embedCalls: string[][] = [];
    const embed = vi.fn(async (texts: string[]) => {
      embedCalls.push(texts);
      return texts.map((_, i) => [1 - i * 0.1, i * 0.1, 0.5]);
    });

    const batchCalls: Array<{
      queryCount: number;
      k: number;
      ownerKind?: string;
    }> = [];
    const singleCalls: Array<{ ownerKind?: string }> = [];

    const scoreLookup = (
      ownerKind: string | undefined,
      queryIdx: number,
    ): Array<{
      ownerId: string;
      score: number;
      text: string;
      meta?: unknown;
    }> => {
      if (ownerKind === "block") {
        return blocks.map((b, i) => ({
          ownerId: b.id,
          score: 0.9 - i * 0.1 + queryIdx * 0.01,
          text: b.title,
        }));
      }
      if (ownerKind === "bullet") {
        return blocks.flatMap((b, i) =>
          b.bullets.map((bul, j) => ({
            ownerId: bul.id,
            score: 0.85 - i * 0.05 - j * 0.02 + queryIdx * 0.01,
            text: bul.canonical,
          })),
        );
      }
      if (ownerKind === "fact") {
        return blocks.flatMap((b, i) =>
          (b.facts ?? []).map((f, j) => ({
            ownerId: f.id,
            score: 0.8 - i * 0.05 - j * 0.03 + queryIdx * 0.01,
            text: f.text,
            meta: { blockId: b.id },
          })),
        );
      }
      return [];
    };

    const vectorSearchBatch = vi.fn(
      async (
        queryVecs: number[][],
        k: number,
        filter?: { ownerKind?: string },
      ) => {
        batchCalls.push({
          queryCount: queryVecs.length,
          k,
          ownerKind: filter?.ownerKind,
        });
        return queryVecs.map((_, qIdx) => scoreLookup(filter?.ownerKind, qIdx));
      },
    );

    const vectorSearch = vi.fn(
      async (
        _queryVec: number[],
        _k: number,
        filter?: { ownerKind?: string },
      ) => {
        singleCalls.push({ ownerKind: filter?.ownerKind });
        return [];
      },
    );

    const result = await synthesizeResume({
      jdText: "We need a Senior ML Engineer with Python and PyTorch.",
      personaId: "ai",
      templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
      deps: {
        listBlocks: async () => blocks,
        listPersonas: async () => [persona],
        embed,
        vectorSearch,
        vectorSearchBatch,
        saveRun: async () => {},
        llmJson: makeStandardLlm() as never,
        compile: async (_t, content) => ({
          tex: "typst",
          content,
          result: { success: true, summary: "ok" },
        }),
      },
    });

    expect(result.report.semanticMatchingDisabled).toBe(false);
    // Stage 2 embedFacets made 1 batched embed call with all 3 JD facets.
    expect(embedCalls).toHaveLength(1);
    expect(embedCalls[0]).toHaveLength(3);

    // Stages 2, 3, and 4 invoked vectorSearchBatch exactly once per stage.
    expect(batchCalls.map((c) => c.ownerKind)).toEqual([
      "block",
      "bullet",
      "fact",
    ]);
    for (const c of batchCalls) {
      expect(c.queryCount).toBe(3);
    }

    // Stage 4 fact search uses k >= Math.max(totalSelectedFacts, 24 * selected.length).
    const selectedCount = result.report.selectedBlockIds.length;
    const factCall = batchCalls.find((c) => c.ownerKind === "fact")!;
    expect(factCall.k).toBeGreaterThanOrEqual(24 * selectedCount);

    // Single vectorSearch was never called for block, bullet, or fact.
    expect(singleCalls.filter((c) => c.ownerKind !== "chunk")).toHaveLength(0);
  });

  it("falls back to concurrent deps.vectorSearch with identical scores and allSearchesFailed handling", async () => {
    const blocks = [
      makeBlock("exp_1", ["Python", "PyTorch"], 2),
      makeBlock("exp_2", ["Python", "Go"], 2),
    ];

    const facetHits = (
      queryVec: number[],
      ownerKind: string | undefined,
    ): Array<{
      ownerId: string;
      score: number;
      text: string;
      meta?: unknown;
    }> => {
      const qIdx = Math.round((1 - (queryVec[0] ?? 1)) * 10);
      if (ownerKind === "block") {
        return [
          { ownerId: "exp_1", score: 0.7 + qIdx * 0.05, text: "exp_1" },
          { ownerId: "exp_2", score: 0.4 + qIdx * 0.02, text: "exp_2" },
        ];
      }
      if (ownerKind === "bullet") {
        return [
          { ownerId: "exp_1_b1", score: 0.8 + qIdx * 0.02, text: "b1" },
          { ownerId: "exp_1_b2", score: 0.6 + qIdx * 0.02, text: "b2" },
          { ownerId: "exp_2_b1", score: 0.5 + qIdx * 0.02, text: "b1" },
          { ownerId: "exp_2_b2", score: 0.9 - qIdx * 0.02, text: "b2" },
        ];
      }
      if (ownerKind === "fact") {
        return [
          {
            ownerId: "exp_1_f1",
            score: 0.2,
            text: "f1",
            meta: { blockId: "exp_1" },
          },
          {
            ownerId: "exp_1_f2",
            score: 0.9,
            text: "f2",
            meta: { blockId: "exp_1" },
          },
        ];
      }
      return [];
    };

    const runWith = async (useBatch: boolean) =>
      synthesizeResume({
        jdText: "We need a Senior ML Engineer with Python and PyTorch.",
        personaId: "ai",
        templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
        deps: {
          listBlocks: async () => blocks,
          listPersonas: async () => [persona],
          embed: async (texts) =>
            texts.map((_, i) => [1 - i * 0.1, i * 0.1, 0.5]),
          vectorSearch: async (q, _k, filter) =>
            facetHits(q, filter?.ownerKind),
          ...(useBatch
            ? {
                vectorSearchBatch: async (qs, _k, filter) =>
                  qs.map((q) => facetHits(q, filter?.ownerKind)),
              }
            : {}),
          saveRun: async () => {},
          llmJson: makeStandardLlm() as never,
          compile: async (_t, content) => ({
            tex: "typst",
            content,
            result: { success: true, summary: "ok" },
          }),
        },
      });

    const batchRes = await runWith(true);
    const fallbackRes = await runWith(false);

    expect(fallbackRes.report.scored).toEqual(batchRes.report.scored);
    expect(fallbackRes.report.selectedBlockIds).toEqual(
      batchRes.report.selectedBlockIds,
    );
    expect(fallbackRes.report.blockFacts).toEqual(batchRes.report.blockFacts);

    // When all block searches fail in fallback mode, semanticMatchingDisabled is flipped on.
    const failedRes = await synthesizeResume({
      jdText: "We need a Senior ML Engineer with Python and PyTorch.",
      personaId: "ai",
      templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
      deps: {
        listBlocks: async () => blocks,
        listPersonas: async () => [persona],
        embed: async (texts) => texts.map(() => [1, 0, 0]),
        vectorSearch: async () => {
          throw new Error("sqlite busy");
        },
        saveRun: async () => {},
        llmJson: makeStandardLlm() as never,
        compile: async (_t, content) => ({
          tex: "typst",
          content,
          result: { success: true, summary: "ok" },
        }),
      },
    });
    expect(failedRes.report.semanticMatchingDisabled).toBe(true);
    expect(
      failedRes.report.notices.some((n) =>
        /all block vector searches failed/i.test(n),
      ),
    ).toBe(true);
  });
});

describe("bounded concurrency in Stage 5 and Stage 6", () => {
  it("overlaps Stage 5 block rewrites up to AI_MAX_CONCURRENCY (3), preserves order and monotonic progress", async () => {
    const blocks = [
      makeBlock("exp_1", ["Python", "PyTorch"], 1, "experience"),
      makeBlock("exp_2", ["Python", "PyTorch"], 1, "experience"),
      makeBlock("exp_3", ["Python", "PyTorch"], 1, "experience"),
      makeBlock("proj_1", ["Python", "PyTorch"], 1, "project"),
      makeBlock("proj_2", ["Python", "PyTorch"], 1, "project"),
      makeBlock("proj_3", ["Python", "PyTorch"], 1, "project"),
    ];

    const perBlockDelayMs = 60;
    let active = 0;
    let peakActive = 0;
    let rewriteCount = 0;
    const rewriteProgressValues: number[] = [];

    const t0 = performance.now();
    const result = await synthesizeResume({
      jdText: "We need a Senior ML Engineer with Python and PyTorch.",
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
        embed: async () => {
          throw new Error("no embed");
        },
        vectorSearch: async () => [],
        saveRun: async () => {},
        llmJson: makeStandardLlm(async (blockId, sig) => {
          rewriteCount += 1;
          active += 1;
          if (active > peakActive) peakActive = active;
          // Stagger delays so later blocks finish earlier than earlier blocks,
          // verifying deterministic output order preservation.
          const idx = Number(blockId.split("_")[1] ?? "1");
          const delay = perBlockDelayMs + (idx % 2 === 0 ? 0 : 15);
          try {
            await sleepAbortable(delay, sig);
          } finally {
            active -= 1;
          }
        }) as never,
        compile: async (_t, content) => ({
          tex: "typst",
          content,
          result: { success: true, summary: "ok" },
        }),
      },
    });
    const elapsedMs = performance.now() - t0;

    // Must have selected at least 4 blocks to test concurrency > 3 queueing.
    expect(rewriteCount).toBeGreaterThanOrEqual(4);
    expect(peakActive).toBe(AI_MAX_CONCURRENCY);
    expect(peakActive).toBeLessThanOrEqual(AI_MAX_CONCURRENCY);
    // Sequential execution would take >= rewriteCount * perBlockDelayMs.
    // With concurrency 3, elapsed time must be strictly faster than sequential.
    expect(elapsedMs).toBeLessThan(rewriteCount * perBlockDelayMs * 0.75);

    // Monotonic progress throughout Stage 5.
    expect(rewriteProgressValues.length).toBeGreaterThan(0);
    for (let i = 1; i < rewriteProgressValues.length; i++) {
      expect(rewriteProgressValues[i]!).toBeGreaterThanOrEqual(
        rewriteProgressValues[i - 1]!,
      );
    }

    // Deterministic selected ordering preserved in assembled output.
    expect(result.report.blockFacts?.map((b) => b.blockId)).toEqual(
      result.report.selectedBlockIds,
    );
  });

  it("overlaps Stage 6 repairFlagged up to AI_MAX_CONCURRENCY (3) and preserves verdict order", async () => {
    const bulletIds = ["b1", "b2", "b3", "b4", "b5", "b6"];
    const draft: RewrittenBlockDraft = {
      block: {
        id: "exp_1",
        kind: "experience",
        title: "Staff Engineer",
        org: "ScaleCorp",
        dateRange: { start: "2021-01", end: null },
        personas: ["ai"],
        domains: ["ml"],
        skills: [{ name: "Python", level: 4 }],
        seniorityLevel: "senior",
        bullets: bulletIds.map((id) => ({
          id,
          canonical: `Built Python service ${id} with 25% gain`,
          variants: {},
          metrics: [{ value: "25%", kind: "improvement" }],
          evidenceRefs: [],
          locked: false,
        })),
        facts: [],
        updatedAt: "2024-01-01T00:00:00.000Z",
      },
      bullets: bulletIds.map((id) => ({
        id,
        text: `Bad ungrounded text for ${id}`,
        usedCanonical: false,
        fallbackReason: null,
      })),
      evidence: [],
      score: 0.9,
      components: {
        embedding: 0.9,
        skills: 0.9,
        persona: 0.9,
        recency: 0.9,
        seniority: 0.9,
      },
    };

    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: bulletIds.map((id) => ({
        blockId: "exp_1",
        bulletId: id,
        grounded: false,
        keywordHits: [],
        flags: ["unsupported-claim"],
      })),
    };

    const delayMs = 60;
    let active = 0;
    let peakActive = 0;
    const round2Order: string[] = [];
    const attempts = new Map<string, number>();

    const mockLlm = vi.fn(
      async <T>(opts: {
        label?: string;
        signal?: AbortSignal;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        const label = opts.label ?? "";
        const bulletId = label.split(":").pop()!;
        const n = (attempts.get(bulletId) ?? 0) + 1;
        attempts.set(bulletId, n);
        if (n === 2) round2Order.push(bulletId);

        active += 1;
        if (active > peakActive) peakActive = active;
        // Finish later items faster to test order preservation in stillBad.
        const idx = Number(bulletId.slice(1));
        try {
          await sleepAbortable(delayMs + (6 - idx) * 5, opts.signal);
        } finally {
          active -= 1;
        }

        // Fail round 1 for b2 and b5 so round 2 retries them in verdict order.
        if (n === 1 && (bulletId === "b2" || bulletId === "b5")) {
          throw new Error("transient repair error");
        }
        const v = {
          bullets: [
            {
              id: bulletId,
              text: `Repaired Python service ${bulletId} with 25% gain`,
            },
          ],
        };
        if (!opts.validate(v)) throw new Error("bad repair");
        return v as T;
      },
    );

    const t0 = performance.now();
    const repaired = await repairFlagged(
      [draft],
      critique,
      profile,
      persona,
      140,
      {
        llmJson: mockLlm as never,
        maxRetries: 2,
      },
    );
    const elapsedMs = performance.now() - t0;

    expect(peakActive).toBe(AI_MAX_CONCURRENCY);
    expect(peakActive).toBeLessThanOrEqual(AI_MAX_CONCURRENCY);
    // 6 calls in round 1 + 2 calls in round 2 = 8 calls; sequential >= 480ms.
    expect(elapsedMs).toBeLessThan(8 * delayMs * 0.75);
    // Round 2 retried only b2 and b5 in deterministic original verdict order.
    expect(round2Order).toEqual(["b2", "b5"]);
    // All bullets remain in original order and were repaired.
    expect(repaired[0]!.bullets.map((b) => b.id)).toEqual(bulletIds);
    for (const b of repaired[0]!.bullets) {
      expect(b.usedCanonical).toBe(false);
      expect(b.text).toContain("25%");
    }
  });

  it("cancels in-flight workers and prevents queued workers from starting on AbortSignal", async () => {
    // 1. Stage 5 abort test
    const blocks = [
      makeBlock("exp_1", ["Python", "PyTorch"], 0, "experience"),
      makeBlock("exp_2", ["Python", "PyTorch"], 0, "experience"),
      makeBlock("exp_3", ["Python", "PyTorch"], 0, "experience"),
      makeBlock("proj_1", ["Python", "PyTorch"], 0, "project"),
      makeBlock("proj_2", ["Python", "PyTorch"], 0, "project"),
      makeBlock("proj_3", ["Python", "PyTorch"], 0, "project"),
    ];
    const controller5 = new AbortController();
    const startedStage5: string[] = [];

    await expect(
      synthesizeResume({
        jdText: "We need a Senior ML Engineer with Python and PyTorch.",
        personaId: "ai",
        templateId: TYPST_ATS_SINGLE_TEMPLATE.id,
        signal: controller5.signal,
        deps: {
          listBlocks: async () => blocks,
          listPersonas: async () => [persona],
          embed: async () => {
            throw new Error("no embed");
          },
          vectorSearch: async () => [],
          saveRun: async () => {},
          llmJson: makeStandardLlm(async (blockId, sig) => {
            startedStage5.push(blockId);
            if (startedStage5.length === AI_MAX_CONCURRENCY) {
              setTimeout(() => controller5.abort(), 15);
            }
            await sleepAbortable(200, sig);
          }) as never,
          compile: async (_t, content) => ({
            tex: "typst",
            content,
            result: { success: true, summary: "ok" },
          }),
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Only the initial concurrent wave started; queued blocks never launched.
    expect(startedStage5.length).toBeLessThanOrEqual(AI_MAX_CONCURRENCY);

    // 2. Stage 6 abort test
    const bulletIds = ["b1", "b2", "b3", "b4", "b5", "b6"];
    const draft: RewrittenBlockDraft = {
      block: {
        id: "exp_1",
        kind: "experience",
        title: "Staff Engineer",
        org: "ScaleCorp",
        dateRange: { start: "2021-01", end: null },
        personas: ["ai"],
        domains: ["ml"],
        skills: [{ name: "Python", level: 4 }],
        seniorityLevel: "senior",
        bullets: bulletIds.map((id) => ({
          id,
          canonical: `Built Python service ${id} with 25% gain`,
          variants: {},
          metrics: [{ value: "25%", kind: "improvement" }],
          evidenceRefs: [],
          locked: false,
        })),
        facts: [],
        updatedAt: "2024-01-01T00:00:00.000Z",
      },
      bullets: bulletIds.map((id) => ({
        id,
        text: `Bad ungrounded text for ${id}`,
        usedCanonical: false,
        fallbackReason: null,
      })),
      evidence: [],
      score: 0.9,
      components: {
        embedding: 0.9,
        skills: 0.9,
        persona: 0.9,
        recency: 0.9,
        seniority: 0.9,
      },
    };
    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: bulletIds.map((id) => ({
        blockId: "exp_1",
        bulletId: id,
        grounded: false,
        keywordHits: [],
        flags: ["unsupported-claim"],
      })),
    };

    const controller6 = new AbortController();
    const startedStage6: string[] = [];

    await expect(
      repairFlagged([draft], critique, profile, persona, 140, {
        signal: controller6.signal,
        maxRetries: 2,
        llmJson: vi.fn(
          async (opts: { label?: string; signal?: AbortSignal }) => {
            startedStage6.push(opts.label ?? "");
            if (startedStage6.length === AI_MAX_CONCURRENCY) {
              setTimeout(() => controller6.abort(), 15);
            }
            await sleepAbortable(200, opts.signal);
            return { bullets: [] };
          },
        ) as never,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(startedStage6.length).toBeLessThanOrEqual(AI_MAX_CONCURRENCY);
  });
});
