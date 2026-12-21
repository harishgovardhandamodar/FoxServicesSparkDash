import { describe, expect, it } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { SparkCard } from "./SparkCard";

describe("Overview cache chip", () => {
  it("adds no chip when the engine reports no cache group", () => {
    const spark = makeSpark("spark-1");
    Object.assign(spark.metrics.llm[0], {
      backend: "tensorfold",
      cache: { status: "unavailable", source: "health", reason: "engine reports no cache group" },
    });
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.textContent).not.toContain("active ·");
  });
});
