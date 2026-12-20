import { lazy } from "react";
import { STORAGE_ID, SHOWCASE_ID, benchTypeOf } from "./constants";
import { preloadBenchType } from "./components/bench/benchLoaders";

/**
 * Loaders for the heavy routes that are split out of the initial bundle.
 * Vite turns each `import()` into its own chunk; React.lazy renders the named
 * export, and the preload helpers let navigation hint the browser on hover or
 * focus without waiting for the click.
 */
export const loadStoragePage = () => import("./components/StoragePage/StoragePage");
export const loadShowcaseView = () => import("./components/ShowcasePage/ShowcaseView");
export const loadShowcasePage = () => import("./components/ShowcasePage/ShowcasePage");
export const loadBenchPage = () => import("./components/bench/BenchPage");

export const LazyStoragePage = lazy(() =>
  loadStoragePage().then((m) => ({ default: m.StoragePage }))
);
export const LazyShowcaseView = lazy(() =>
  loadShowcaseView().then((m) => ({ default: m.ShowcaseView }))
);
export const LazyShowcasePage = lazy(() =>
  loadShowcasePage().then((m) => ({ default: m.ShowcasePage }))
);
export const LazyBenchPage = lazy(() =>
  loadBenchPage().then((m) => ({ default: m.BenchPage }))
);

export function preloadStoragePage(): Promise<unknown> {
  return loadStoragePage();
}

export function preloadShowcaseView(): Promise<unknown> {
  return loadShowcaseView();
}

export function preloadShowcasePage(): Promise<unknown> {
  return loadShowcasePage();
}

export function preloadBenchPage(type?: string | null): Promise<unknown> {
  if (type) preloadBenchType(type);
  return loadBenchPage();
}

/**
 * Warm the chunk for a navigation target. Returns the pending load when the
 * target is a split route, or null for eagerly bundled destinations.
 */
export function preloadRouteTarget(target: string): Promise<unknown> | null {
  const bench = benchTypeOf(target);
  if (bench) return preloadBenchPage(bench);
  if (target === STORAGE_ID) return preloadStoragePage();
  if (target === SHOWCASE_ID) return preloadShowcaseView();
  return null;
}
