import { describe, expect, it, vi } from "vitest";
import { AI_MAX_CONCURRENCY } from "@/lib/ai-assist";
import type { ExperienceBlock, Persona } from "@/lib/career/types";
import { repairFlagged } from "@/lib/resume-synthesis/critic";
import {
  embeddingScoresByBlock,
  embeddingScoresByBullet,
  embedFacets,
  retrieveBlockFacts,
  synthesizeResume,
} from "@/lib/resume-synthesis/orchestrator";
import type {
  CriticResult,
  JDProfile,
  JdFacets,
  RewrittenBlockDraft,
} from "@/lib/resume-synthesis/types";
import { TYPST_ATS_SINGLE_TEMPLATE } from "@/lib/resume-templates";

const persona: Persona = {
  id: "ai",
  label: "AI",
  skillWeights: {},
  defaultTemplateId: TYPST_ATS_SINGLE_TEMPLATE.id,
  sectionOrder: ["skills", "experience", "education", "projects"],
  toneDirective: "concise, impact-first",
};

const profile: JDProfile = {
  roleTitle: "Senior ML Engineer",
  seniority: "senior",
  mustHaveSkills: ["Python"],
  niceToHaveSkills: ["PyTorch"],
  domains: ["ml"],
  atsKeywords: ["Python", "PyTorch", "ML"],
  toneSignals: ["technical"],
  responsibilitiesText: "Build distributed ML pipelines",
  qualificationsText: "5+ years Python and PyTorch",
};

function makeBlock(
  id: string,
  bullets: Array<{
    id: string;
    canonical: string;
    metrics?: string[];
    locked?: boolean;
  }>,
  skills: string[] = ["Python"],
): ExperienceBlock {
  return {
    id,
    kind: "experience",
    title: `Engineer ${id}`,
    org: `Org ${id}`,
    dateRange: { start: "2021-01", end: "2024-01" },
    personas: ["ai"],
    domains: ["ml"],
    skills: skills.map((name) => ({ name, level: 4 as const })),
    seniorityLevel: "senior",
    bullets: bullets.map((b) => ({
      id: b.id,
      canonical: b.canonical,
      variants: {},
      metrics: (b.metrics ?? []).map((value) => ({ value, kind: "pct" })),
      evidenceRefs: [],
      locked: b.locked ?? false,
    })),
    facts: [],
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeDraft(
  block: ExperienceBlock,
  rewrittenTexts: Record<string, string>,
  evidence: string[] = ["Shared block evidence"],
): RewrittenBlockDraft {
  return {
    block,
    bullets: block.bullets.map((b) => ({
      id: b.id,
      text: rewrittenTexts[b.id] ?? b.canonical,
      usedCanonical: false,
      fallbackReason: null,
      sourceFactIds: [],
      sourceBulletId: b.id,
    })),
    evidence,
    score: 0.9,
    components: {
      embedding: 0.9,
      skills: 0.9,
      persona: 1,
      recency: 0.8,
      seniority: 1,
    },
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Stage 2-4 batched facet embeddings and concurrent vector searches", () => {
  it("embedFacets sends all three facets in a single batched embed call", async () => {
    const embedCalls: string[][] = [];
    const progressCalls: Array<{
      detail: string;
      index: number;
      total: number;
    }> = [];

    const facets = await embedFacets(
      "Full JD text for Senior ML Engineer",
      profile,
      async (texts) => {
        embedCalls.push([...texts]);
        return [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ];
      },
      (detail, index, total) => {
        progressCalls.push({ detail, index, total });
      },
    );

    expect(embedCalls).toHaveLength(1);
    expect(embedCalls[0]).toHaveLength(3);
    expect(facets.semanticMatchingDisabled).toBe(false);
    expect(facets.full).toEqual([1, 0, 0]);
    expect(facets.responsibilities).toEqual([0, 1, 0]);
    expect(facets.qualifications).toEqual([0, 0, 1]);
    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0]?.index).toBe(3);
    expect(progressCalls[0]?.total).toBe(3);
  });

  it("embeddingScoresByBlock, embeddingScoresByBullet, and retrieveBlockFacts dispatch facet vectorSearch calls concurrently with deterministic scores", async () => {
    const facets: JdFacets = {
      full: [1, 0, 0],
      responsibilities: [0, 1, 0],
      qualifications: [0, 0, 1],
      semanticMatchingDisabled: false,
    };

    // 1. embeddingScoresByBlock
    let blockInFlight = 0;
    let blockMaxInFlight = 0;
    const blockResult = await embeddingScoresByBlock(
      facets,
      ["blk_a", "blk_b"],
      async (q) => {
        blockInFlight += 1;
        blockMaxInFlight = Math.max(blockMaxInFlight, blockInFlight);
        // Resolve in reverse facet order to verify deterministic merging.
        await delay(q[0] === 1 ? 30 : q[1] === 1 ? 15 : 5);
        blockInFlight -= 1;
        if (q[0] === 1) {
          return [{ ownerId: "blk_a", score: 0.72, text: "", meta: null }];
        }
        if (q[1] === 1) {
          return [
            { ownerId: "blk_a", score: 0.85, text: "", meta: null },
            { ownerId: "blk_b", score: 0.4, text: "", meta: null },
          ];
        }
        return [{ ownerId: "blk_b", score: 0.91, text: "", meta: null }];
      },
    );
    expect(blockMaxInFlight).toBe(3);
    expect(blockResult.allSearchesFailed).toBe(false);
    expect(blockResult.map.get("blk_a")).toBe(0.85);
    expect(blockResult.map.get("blk_b")).toBe(0.91);

    // 2. embeddingScoresByBullet
    let bulletInFlight = 0;
    let bulletMaxInFlight = 0;
    const bulletResult = await embeddingScoresByBullet(
      facets,
      ["b1", "b2"],
      async (q) => {
        bulletInFlight += 1;
        bulletMaxInFlight = Math.max(bulletMaxInFlight, bulletInFlight);
        await delay(q[0] === 1 ? 30 : q[1] === 1 ? 15 : 5);
        bulletInFlight -= 1;
        if (q[0] === 1) {
          return [{ ownerId: "b1", score: 0.6, text: "", meta: null }];
        }
        if (q[1] === 1) {
          return [{ ownerId: "b1", score: 0.88, text: "", meta: null }];
        }
        return [{ ownerId: "b2", score: 0.77, text: "", meta: null }];
      },
    );
    expect(bulletMaxInFlight).toBe(3);
    expect(bulletResult.get("b1")).toBe(0.88);
    expect(bulletResult.get("b2")).toBe(0.77);

    // 3. retrieveBlockFacts
    const blockWithFacts: ExperienceBlock = {
      ...makeBlock("blk_facts", []),
      facts: [
        {
          id: "f1",
          text: "Built cache cutting latency 30%",
          skills: ["Go"],
          metrics: [{ value: "30%", kind: "pct" }],
          source: "manual",
          createdAt: "2024-01-01T00:00:00.000Z",
        },
        {
          id: "f2",
          text: "Built Python training pipeline",
          skills: ["Python"],
          metrics: [],
          source: "manual",
          createdAt: "2024-01-01T00:00:00.000Z",
        },
      ],
    };
    let factInFlight = 0;
    let factMaxInFlight = 0;
    const rankedFacts = await retrieveBlockFacts(
      blockWithFacts,
      profile,
      facets,
      async (q) => {
        factInFlight += 1;
        factMaxInFlight = Math.max(factMaxInFlight, factInFlight);
        await delay(q[0] === 1 ? 30 : q[1] === 1 ? 15 : 5);
        factInFlight -= 1;
        if (q[0] === 1) {
          return [
            {
              ownerId: "f1",
              score: 0.8,
              text: "",
              meta: { blockId: "blk_facts" },
            },
          ];
        }
        if (q[1] === 1) {
          return [
            {
              ownerId: "f1",
              score: 0.7,
              text: "",
              meta: { blockId: "blk_facts" },
            },
            {
              ownerId: "f2",
              score: 0.2,
              text: "",
              meta: { blockId: "blk_facts" },
            },
          ];
        }
        return [
          {
            ownerId: "f2",
            score: 0.3,
            text: "",
            meta: { blockId: "blk_facts" },
          },
        ];
      },
    );
    expect(factMaxInFlight).toBe(3);
    expect(rankedFacts.map((f) => f.id)).toEqual(["f1", "f2"]);
  });
});

describe("Stage 6 batched per-block critic repairs", () => {
  it("invokes llmJson only once per affected block (2 calls for 4 bullets across 2 blocks) and caps concurrency at AI_MAX_CONCURRENCY", async () => {
    const blk1 = makeBlock("blk1", [
      { id: "blk1_b1", canonical: "Reduced p99 latency 40%", metrics: ["40%"] },
      { id: "blk1_b2", canonical: "Scaled throughput 3x", metrics: ["3x"] },
    ]);
    const blk2 = makeBlock("blk2", [
      {
        id: "blk2_b1",
        canonical: "Cut cloud spend by $120k",
        metrics: ["$120k"],
      },
      { id: "blk2_b2", canonical: "Improved recall by 18%", metrics: ["18%"] },
    ]);

    const drafts = [
      makeDraft(blk1, {
        blk1_b1: "Bad bullet 1",
        blk1_b2: "Bad bullet 2",
      }),
      makeDraft(blk2, {
        blk2_b1: "Bad bullet 3",
        blk2_b2: "Bad bullet 4",
      }),
    ];

    const critique: CriticResult = {
      atsCoveragePct: 60,
      programmaticFlags: [],
      verdicts: [
        {
          blockId: "blk1",
          bulletId: "blk1_b1",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: "blk1",
          bulletId: "blk1_b2",
          grounded: false,
          keywordHits: [],
          flags: ["metric-changed"],
        },
        {
          blockId: "blk2",
          bulletId: "blk2_b1",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: "blk2",
          bulletId: "blk2_b2",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
      ],
    };

    const labels: string[] = [];
    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        prompt?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        labels.push(opts.label ?? "");
        if (opts.label === "repair:blk1") {
          expect(opts.prompt).toContain("blk1_b1");
          expect(opts.prompt).toContain("blk1_b2");
          const v = {
            bullets: [
              { id: "blk1_b1", text: "Reduced Python p99 latency 40%" },
              { id: "blk1_b2", text: "Scaled ML throughput 3x" },
            ],
          };
          if (!opts.validate(v)) throw new Error("invalid");
          return v as T;
        }
        if (opts.label === "repair:blk2") {
          expect(opts.prompt).toContain("blk2_b1");
          expect(opts.prompt).toContain("blk2_b2");
          const v = {
            bullets: [
              { id: "blk2_b1", text: "Cut ML cloud spend by $120k" },
              { id: "blk2_b2", text: "Improved PyTorch recall by 18%" },
            ],
          };
          if (!opts.validate(v)) throw new Error("invalid");
          return v as T;
        }
        throw new Error(`unexpected label: ${opts.label}`);
      },
    );

    const out = await repairFlagged(drafts, critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 2,
    });

    // 4 flagged bullets across 2 blocks → exactly 2 LLM calls total
    expect(llmJson).toHaveBeenCalledTimes(2);
    expect(labels.sort()).toEqual(["repair:blk1", "repair:blk2"]);
    expect(out[0]!.bullets[0]!.text).toContain("40%");
    expect(out[0]!.bullets[1]!.text).toContain("3x");
    expect(out[1]!.bullets[0]!.text).toContain("$120k");
    expect(out[1]!.bullets[1]!.text).toContain("18%");
  });

  it("caps concurrent block-repair calls at AI_MAX_CONCURRENCY (3) across 5 affected blocks", async () => {
    const blocks = Array.from({ length: 5 }, (_, idx) =>
      makeBlock(`blk_${idx}`, [
        {
          id: `blk_${idx}_b1`,
          canonical: `Improved latency ${10 + idx}%`,
          metrics: [`${10 + idx}%`],
        },
      ]),
    );
    const drafts = blocks.map((b) =>
      makeDraft(b, { [`${b.id}_b1`]: "Hallucinated text" }),
    );
    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: blocks.map((b) => ({
        blockId: b.id,
        bulletId: `${b.id}_b1`,
        grounded: false,
        keywordHits: [],
        flags: ["unsupported-claim"],
      })),
    };

    let active = 0;
    let peak = 0;
    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(25);
        active -= 1;
        const blockId = (opts.label ?? "").replace("repair:", "");
        const idx = Number(blockId.split("_")[1]);
        const v = {
          bullets: [
            {
              id: `${blockId}_b1`,
              text: `Improved Python latency ${10 + idx}%`,
            },
          ],
        };
        if (!opts.validate(v)) throw new Error("invalid");
        return v as T;
      },
    );

    const out = await repairFlagged(drafts, critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 1,
    });

    expect(llmJson).toHaveBeenCalledTimes(5);
    expect(peak).toBe(AI_MAX_CONCURRENCY);
    expect(out.map((d) => d.block.id)).toEqual(blocks.map((b) => b.id));
  });

  it("keeps valid bullet on partial batch failure and retries only the metric-losing bullet in round 2", async () => {
    const blk = makeBlock("blk1", [
      { id: "b1", canonical: "Cut latency 40% via caching", metrics: ["40%"] },
      { id: "b2", canonical: "Boosted QPS by 5x", metrics: ["5x"] },
    ]);
    const drafts = [makeDraft(blk, { b1: "Ungrounded 1", b2: "Ungrounded 2" })];
    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: [
        {
          blockId: "blk1",
          bulletId: "b1",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: "blk1",
          bulletId: "b2",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
      ],
    };

    const prompts: string[] = [];
    let round = 0;
    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        prompt?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        round += 1;
        prompts.push(opts.prompt ?? "");
        if (round === 1) {
          // b1 succeeds, b2 loses its required "5x" metric
          const v = {
            bullets: [
              { id: "b1", text: "Cut Python latency 40% via caching" },
              { id: "b2", text: "Boosted QPS dramatically" },
            ],
          };
          if (!opts.validate(v)) throw new Error("invalid");
          return v as T;
        }
        // Round 2 should only ask for b2
        const v = {
          bullets: [{ id: "b2", text: "Boosted Python QPS by 5x" }],
        };
        if (!opts.validate(v)) throw new Error("invalid");
        return v as T;
      },
    );

    const out = await repairFlagged(drafts, critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 2,
    });

    expect(llmJson).toHaveBeenCalledTimes(2);
    expect(prompts[0]).toContain('"id": "b1"');
    expect(prompts[0]).toContain('"id": "b2"');
    expect(prompts[1]).not.toContain('"id": "b1"');
    expect(prompts[1]).toContain('"id": "b2"');

    const b1 = out[0]!.bullets.find((b) => b.id === "b1");
    const b2 = out[0]!.bullets.find((b) => b.id === "b2");
    expect(b1?.text).toBe("Cut Python latency 40% via caching");
    expect(b1?.usedCanonical).toBe(false);
    expect(b2?.text).toBe("Boosted Python QPS by 5x");
    expect(b2?.usedCanonical).toBe(false);
  });

  it("moves omitted bullets and non-abort block errors to stillBad and falls back to canonical on the final round", async () => {
    const blk = makeBlock("blk1", [
      { id: "b1", canonical: "Canonical 1 with 15%", metrics: ["15%"] },
      { id: "b2", canonical: "Canonical 2 with 25%", metrics: ["25%"] },
    ]);
    const drafts = [makeDraft(blk, { b1: "Bad 1", b2: "Bad 2" })];
    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: [
        {
          blockId: "blk1",
          bulletId: "b1",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: "blk1",
          bulletId: "b2",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
      ],
    };

    let round = 0;
    const llmJson = vi.fn(
      async <T>(opts: { validate: (v: unknown) => v is T }): Promise<T> => {
        round += 1;
        if (round === 1) {
          // Omit b2 completely; repair b1 validly
          const v = {
            bullets: [{ id: "b1", text: "Fixed 1 with 15%" }],
          };
          if (!opts.validate(v)) throw new Error("invalid");
          return v as T;
        }
        // Round 2 throws non-abort error → b2 falls back to canonical
        throw new Error("provider timeout");
      },
    );

    const out = await repairFlagged(drafts, critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 2,
    });

    expect(llmJson).toHaveBeenCalledTimes(2);
    const b1 = out[0]!.bullets.find((b) => b.id === "b1");
    const b2 = out[0]!.bullets.find((b) => b.id === "b2");
    expect(b1?.text).toBe("Fixed 1 with 15%");
    expect(b1?.usedCanonical).toBe(false);
    expect(b2?.text).toBe("Canonical 2 with 25%");
    expect(b2?.usedCanonical).toBe(true);
    expect(b2?.fallbackReason).toBe("llm-failed");
  });

  it("resolves locked bullets and uncited fact-only bullets deterministically without LLM calls", async () => {
    const blk = makeBlock("blk1", [
      {
        id: "b_locked",
        canonical: "LOCKED CANONICAL 99%",
        metrics: ["99%"],
        locked: true,
      },
    ]);
    const draft = makeDraft(blk, { b_locked: "MUTATED" });
    draft.bullets.push({
      id: "fact_orphan",
      text: "Hallucinated fact-only bullet",
      usedCanonical: false,
      sourceFactIds: [],
      sourceBulletId: null,
    });

    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: [
        {
          blockId: "blk1",
          bulletId: "b_locked",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: "blk1",
          bulletId: "fact_orphan",
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
      ],
    };

    const llmJson = vi.fn(async () => {
      throw new Error(
        "LLM should not be called for locked or uncited fact bullets",
      );
    });

    const out = await repairFlagged([draft], critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 2,
    });

    expect(llmJson).not.toHaveBeenCalled();
    expect(out[0]!.bullets).toHaveLength(1);
    expect(out[0]!.bullets[0]!.id).toBe("b_locked");
    expect(out[0]!.bullets[0]!.text).toBe("LOCKED CANONICAL 99%");
    expect(out[0]!.bullets[0]!.usedCanonical).toBe(true);
    expect(out[0]!.bullets[0]!.fallbackReason).toBe("locked");
  });
});

describe("Stage 5 & Stage 6 concurrency benchmarks", () => {
  it("runs Stage 5 block rewrites concurrently (capped at 3), preserves order & monotonic progress, and cuts latency >= 2x", async () => {
    const CALL_LATENCY_MS = 60;
    const blocks: ExperienceBlock[] = [
      ...Array.from({ length: 3 }, (_, i) =>
        makeBlock(
          `exp_${i}`,
          [
            {
              id: `exp_${i}_b1`,
              canonical: `Shipped Python service with ${20 + i}% gain`,
              metrics: [`${20 + i}%`],
            },
          ],
          ["Python", "PyTorch"],
        ),
      ),
      ...Array.from({ length: 2 }, (_, i) => ({
        ...makeBlock(
          `proj_${i}`,
          [
            {
              id: `proj_${i}_b1`,
              canonical: `Built ML pipeline with ${30 + i}% gain`,
              metrics: [`${30 + i}%`],
            },
          ],
          ["Python", "PyTorch"],
        ),
        kind: "project" as const,
      })),
    ];

    let rewriteActive = 0;
    let rewritePeak = 0;
    const rewriteProgressValues: number[] = [];

    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        const label = opts.label ?? "";
        if (label === "jd-analysis") {
          if (!opts.validate(profile)) throw new Error("bad profile");
          return profile as T;
        }
        if (label.startsWith("distill:") || label.startsWith("rewrite:")) {
          const blockId = label.slice(label.indexOf(":") + 1);
          const idx = Number(blockId.split("_")[1]);
          const metric = blockId.startsWith("proj_")
            ? `${30 + idx}%`
            : `${20 + idx}%`;
          rewriteActive += 1;
          rewritePeak = Math.max(rewritePeak, rewriteActive);
          // Later blocks resolve slightly faster to verify output order preservation.
          await delay(CALL_LATENCY_MS - idx * 2);
          rewriteActive -= 1;
          const v = {
            bullets: [
              {
                id: `${blockId}_b1`,
                text: `Delivered Python service with ${metric} gain (${blockId})`,
              },
            ],
          };
          if (!opts.validate(v)) throw new Error("bad rewrite");
          return v as T;
        }
        if (label === "critic") {
          const v = { atsCoveragePct: 80, verdicts: [] };
          if (!opts.validate(v)) throw new Error("bad critic");
          return v as T;
        }
        if (label === "summary") {
          const v = { summary: "Senior ML Engineer." };
          if (!opts.validate(v)) throw new Error("bad summary");
          return v as T;
        }
        throw new Error(`unexpected label: ${label}`);
      },
    );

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
        vectorSearch: async () => [],
        saveRun: async () => {},
        llmJson: llmJson as never,
        embed: async (texts) => texts.map(() => [0.5, 0.5]),
        compile: async (_t, content) => ({
          tex: "tex",
          content,
          repairs: [],
          result: { success: true, summary: "ok" },
        }),
      },
    });

    const selectedCount = result.report.selectedBlockIds.length;
    expect(selectedCount).toBeGreaterThanOrEqual(4);
    expect(rewritePeak).toBeLessThanOrEqual(AI_MAX_CONCURRENCY);
    expect(rewritePeak).toBeGreaterThanOrEqual(
      Math.min(AI_MAX_CONCURRENCY, selectedCount),
    );

    // Monotonic progress during Stage 5
    for (let i = 1; i < rewriteProgressValues.length; i++) {
      expect(rewriteProgressValues[i]!).toBeGreaterThanOrEqual(
        rewriteProgressValues[i - 1]!,
      );
    }

    // Output block order matches selectedBlockIds order per section
    const renderedIds = [
      ...result.content.experience.map((e) => e.id),
      ...(result.content.projects ?? []).map((p) => p.id),
    ];
    expect(renderedIds).toEqual(result.report.selectedBlockIds);

    // Wall-clock Stage 5 duration must be at least 2x faster than sequential
    const sequentialBaselineMs = selectedCount * (CALL_LATENCY_MS - 10);
    const actualRewriteMs = result.report.stageTimingsMs?.rewriting ?? Infinity;
    expect(actualRewriteMs).toBeLessThan(sequentialBaselineMs / 2);
  });

  it("cuts Stage 6 critic repair wall-clock latency by >= 2x via per-block batching + concurrency", async () => {
    const CALL_LATENCY_MS = 50;
    // 6 flagged bullets across 3 blocks:
    // Sequential per-bullet = 6 * 50ms = 300ms.
    // Batched per-block + concurrency 3 = 1 wave of 3 concurrent calls ~= 50ms (~6x faster).
    const blocks = [0, 1, 2].map((i) =>
      makeBlock(`blk_${i}`, [
        { id: `blk_${i}_b1`, canonical: `Metric ${i}1%`, metrics: [`${i}1%`] },
        { id: `blk_${i}_b2`, canonical: `Metric ${i}2%`, metrics: [`${i}2%`] },
      ]),
    );
    const drafts = blocks.map((b) =>
      makeDraft(b, { [`${b.id}_b1`]: "bad", [`${b.id}_b2`]: "bad" }),
    );
    const critique: CriticResult = {
      atsCoveragePct: 50,
      programmaticFlags: [],
      verdicts: blocks.flatMap((b) => [
        {
          blockId: b.id,
          bulletId: `${b.id}_b1`,
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
        {
          blockId: b.id,
          bulletId: `${b.id}_b2`,
          grounded: false,
          keywordHits: [],
          flags: ["unsupported-claim"],
        },
      ]),
    };

    const llmJson = vi.fn(
      async <T>(opts: {
        label?: string;
        validate: (v: unknown) => v is T;
      }): Promise<T> => {
        await delay(CALL_LATENCY_MS);
        const blockId = (opts.label ?? "").replace("repair:", "");
        const idx = Number(blockId.split("_")[1]);
        const v = {
          bullets: [
            { id: `${blockId}_b1`, text: `Fixed Python metric ${idx}1%` },
            { id: `${blockId}_b2`, text: `Fixed PyTorch metric ${idx}2%` },
          ],
        };
        if (!opts.validate(v)) throw new Error("invalid");
        return v as T;
      },
    );

    const t0 = Date.now();
    await repairFlagged(drafts, critique, profile, persona, 160, {
      llmJson: llmJson as never,
      maxRetries: 1,
    });
    const elapsedMs = Date.now() - t0;

    expect(llmJson).toHaveBeenCalledTimes(3);
    const sequentialBaselineMs = 6 * CALL_LATENCY_MS;
    expect(elapsedMs).toBeLessThan(sequentialBaselineMs / 2);
  });
});
