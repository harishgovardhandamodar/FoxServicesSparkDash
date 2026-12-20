import { Suspense } from "react";
import type { SparkSnapshot } from "../../api/types";
import { benchTypeById } from "./benchCatalog";
import { BenchPageShell } from "./BenchPageShell";
import { BenchSparksContext } from "./SparkChips";
import { useBenchSpark } from "./useBenchSpark";
import {
  LazyDecodeBenchPage,
  LazyPodmanVllmPage,
  LazyPrefillBenchPage,
  LazyQualityBenchPage,
  LazyQualityComparePage,
  LazyToolEvalBenchPage,
} from "./benchLoaders";
import { useTranslation } from "react-i18next";

interface BenchPageProps {
  type: string;
  sparks: readonly SparkSnapshot[];
  benchShareImage?: boolean;
}

/** Router for the benchmark pages: shared header + Spark picker, then the page for this benchmark type. */
export function BenchPage({ type, sparks, benchShareImage = false }: BenchPageProps) {
  const { t } = useTranslation("benchmarks");
  const { spark, select, eligible } = useBenchSpark(sparks);
  const bench = benchTypeById(type);
  let body;
  if (!bench) body = <p className="page-stub">{t("page.unknown")}</p>;
  else if (type === "decode") body = <LazyDecodeBenchPage spark={spark} benchShareImage={benchShareImage} />;
  else if (type === "prefill") body = <LazyPrefillBenchPage spark={spark} benchShareImage={benchShareImage} />;
  else if (type === "quality") body = <LazyQualityBenchPage spark={spark} benchShareImage={benchShareImage} />;
  else if (type === "quality-compare") body = <LazyQualityComparePage />;
  else if (type === "podman-vllm") body = <LazyPodmanVllmPage spark={spark} benchShareImage={benchShareImage} />;
  else body = <LazyToolEvalBenchPage type={type} spark={spark} />;
  // The foxDash benches fold the Spark chips into their own target row (with Remote).
  const ownsPicker = bench?.engine === "foxdash";
  return (
    <BenchPageShell type={type} spark={spark} sparks={eligible} onSelectSpark={select} picker={!ownsPicker}>
      <BenchSparksContext.Provider value={{ sparks: eligible, onSelect: select }}>
        <Suspense fallback={<p className="page-stub" role="status">{t("page.loading")}</p>}>{body}</Suspense>
      </BenchSparksContext.Provider>
    </BenchPageShell>
  );
}
