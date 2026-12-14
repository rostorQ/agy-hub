export type ModelFamily = "Gemini 4" | "Orchestrator" | "Claude" | "기타";
export type EffortKey = "low" | "medium" | "high" | "xhigh";

export interface ModelMeta {
  slug: string;
  family: ModelFamily;
  modelName: string;
  effort: EffortKey | null;
  effortLabel: string | null;
  displayLabel: string;
  compactLabel: string;
}

export interface ModelGroupItem {
  modelName: string;
  variants: ModelMeta[];
}

export interface ModelFamilyGroup {
  family: ModelFamily;
  models: ModelGroupItem[];
}

export const FAMILY_ORDER: ModelFamily[] = ["Gemini 4", "Orchestrator", "Claude", "기타"];

export const EFFORT_ORDER: EffortKey[] = ["low", "medium", "high", "xhigh"];

export const EFFORT_LABELS: Record<EffortKey, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
};

/** Fallback official `agy models` list used only when worker hasn't reported `available_models` yet */
export const DEFAULT_MODEL_SLUGS: string[] = [
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-argon",
  "claude-opus-5-5-low",
  "claude-opus-5-5-medium",
  "claude-opus-5-5-high",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-5-medium",
  "claude-sonnet-5-5-high",
];

function titleCase(s: string): string {
  return s
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()))
    .join(" ");
}

function parseEffortSuffix(slug: string): { base: string; effort: EffortKey | null } {
  const m = slug.match(/^(.*?)-(xhigh|high|medium|low)$/i);
  if (!m) return { base: slug, effort: null };
  return { base: m[1], effort: m[2].toLowerCase() as EffortKey };
}

export function parseModelMeta(rawSlug: string): ModelMeta {
  const slug = rawSlug.trim();
  const low = slug.toLowerCase();

  // 1. Orchestrator family
  if (low === "gemini-pro-orchestrator") {
    return {
      slug,
      family: "Orchestrator",
      modelName: "Carbon",
      effort: null,
      effortLabel: null,
      displayLabel: "Orchestrator (Carbon)",
      compactLabel: "Orch (Carbon)",
    };
  }
  const orchMatch = low.match(/orchestrator-(.+)$/);
  if (orchMatch) {
    const name = titleCase(orchMatch[1]);
    return {
      slug,
      family: "Orchestrator",
      modelName: name,
      effort: null,
      effortLabel: null,
      displayLabel: `Orchestrator (${name})`,
      compactLabel: `Orch (${name})`,
    };
  }

  // 2. Gemini 4 family (e.g. gemini-4-neon-xhigh -> Gemini 4 / Neon / XHigh)
  if (low.startsWith("gemini-4-")) {
    const { base, effort } = parseEffortSuffix(slug.slice("gemini-4-".length));
    const modelName = titleCase(base);
    const effortLabel = effort ? EFFORT_LABELS[effort] : null;
    return {
      slug,
      family: "Gemini 4",
      modelName,
      effort,
      effortLabel,
      displayLabel: effortLabel ? `Gemini 4 ${modelName} (${effortLabel})` : `Gemini 4 ${modelName}`,
      compactLabel: effortLabel ? `${modelName} (${effortLabel})` : modelName,
    };
  }

  // 3. Claude family (e.g. claude-opus-5-5-high -> Claude / Opus 5.5 / High)
  if (low.startsWith("claude-")) {
    const { base, effort } = parseEffortSuffix(slug.slice("claude-".length));
    // Convert trailing numeric version tokens like "opus-5-5" -> "Opus 5.5"
    const verMatch = base.match(/^([a-z]+)-(\d+)-(\d+)$/i);
    const modelName = verMatch
      ? `${titleCase(verMatch[1])} ${verMatch[2]}.${verMatch[3]}`
      : titleCase(base);
    const effortLabel = effort ? EFFORT_LABELS[effort] : null;
    return {
      slug,
      family: "Claude",
      modelName,
      effort,
      effortLabel,
      displayLabel: effortLabel ? `Claude ${modelName} (${effortLabel})` : `Claude ${modelName}`,
      compactLabel: effortLabel ? `${modelName} (${effortLabel})` : modelName,
    };
  }

  // 4. Generic fallback
  const { base, effort } = parseEffortSuffix(slug);
  const effortLabel = effort ? EFFORT_LABELS[effort] : null;
  return {
    slug,
    family: "기타",
    modelName: base || slug,
    effort,
    effortLabel,
    displayLabel: slug,
    compactLabel: slug,
  };
}

export function formatModelDisplay(slug?: string | null): string {
  const clean = (slug ?? "").trim();
  if (!clean) return "기본값 (CLI 설정)";
  return parseModelMeta(clean).displayLabel;
}

export function formatModelCompact(slug?: string | null): string {
  const clean = (slug ?? "").trim();
  if (!clean) return "";
  return parseModelMeta(clean).compactLabel;
}

const MODEL_NAME_PRIORITY: Record<string, number> = {
  Neon: 1,
  Carbon: 2,
  Hydrogen: 3,
  Argon: 4,
  "Opus 5.5": 1,
  "Sonnet 5.5": 2,
};

export function buildModelCatalog(slugs: string[]): ModelFamilyGroup[] {
  const unique = Array.from(new Set(slugs.map((s) => s.trim()).filter(Boolean)));
  const familyMap = new Map<ModelFamily, Map<string, ModelMeta[]>>();

  for (const slug of unique) {
    const meta = parseModelMeta(slug);
    let modelsMap = familyMap.get(meta.family);
    if (!modelsMap) {
      modelsMap = new Map<string, ModelMeta[]>();
      familyMap.set(meta.family, modelsMap);
    }
    const list = modelsMap.get(meta.modelName) ?? [];
    list.push(meta);
    modelsMap.set(meta.modelName, list);
  }

  const groups: ModelFamilyGroup[] = [];
  for (const family of FAMILY_ORDER) {
    const modelsMap = familyMap.get(family);
    if (!modelsMap || modelsMap.size === 0) continue;

    const models: ModelGroupItem[] = Array.from(modelsMap.entries())
      .map(([modelName, variants]) => ({
        modelName,
        variants: variants.sort((a, b) => {
          const ia = a.effort ? EFFORT_ORDER.indexOf(a.effort) : -1;
          const ib = b.effort ? EFFORT_ORDER.indexOf(b.effort) : -1;
          return ia - ib;
        }),
      }))
      .sort((a, b) => {
        const pa = MODEL_NAME_PRIORITY[a.modelName] ?? 99;
        const pb = MODEL_NAME_PRIORITY[b.modelName] ?? 99;
        return pa !== pb ? pa - pb : a.modelName.localeCompare(b.modelName);
      });

    groups.push({ family, models });
  }

  return groups;
}
