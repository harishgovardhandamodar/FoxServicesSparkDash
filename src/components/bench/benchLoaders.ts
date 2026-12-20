import { lazy } from "react";

/**
 * Each benchmark page is its own chunk: opening one benchmark does not pull in
 * the others' code, and hovering the sidebar entry starts the download early.
 */
const loadDecode = () => import("./foxdash/DecodeBenchPage");
const loadPrefill = () => import("./foxdash/PrefillBenchPage");
const loadQuality = () => import("./foxdash/QualityBenchPage");
const loadQualityCompare = () => import("./foxdash/QualityComparePage");
const loadPodmanVllm = () => import("./foxdash/PodmanVllmPage");
const loadToolEval = () => import("./tooleval/ToolEvalBenchPage");

export const LazyDecodeBenchPage = lazy(() =>
  loadDecode().then((m) => ({ default: m.DecodeBenchPage }))
);
export const LazyPrefillBenchPage = lazy(() =>
  loadPrefill().then((m) => ({ default: m.PrefillBenchPage }))
);
export const LazyQualityBenchPage = lazy(() =>
  loadQuality().then((m) => ({ default: m.QualityBenchPage }))
);
export const LazyQualityComparePage = lazy(() =>
  loadQualityCompare().then((m) => ({ default: m.QualityComparePage }))
);
export const LazyPodmanVllmPage = lazy(() =>
  loadPodmanVllm().then((m) => ({ default: m.PodmanVllmPage }))
);
export const LazyToolEvalBenchPage = lazy(() =>
  loadToolEval().then((m) => ({ default: m.ToolEvalBenchPage }))
);

/** Start downloading the chunk for one benchmark type (no-op for unknown types). */
export function preloadBenchType(type: string | null | undefined): void {
  switch (type) {
    case "decode":
      void loadDecode();
      break;
    case "prefill":
      void loadPrefill();
      break;
    case "quality":
    case "quality-compare":
      // Quality compare opens from the quality bench's sub-tab, so warm both.
      void loadQuality();
      if (type === "quality-compare") void loadQualityCompare();
      break;
    case "podman-vllm":
      void loadPodmanVllm();
      break;
    default:
      if (type) void loadToolEval();
      break;
  }
}
