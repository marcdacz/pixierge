import { expect, type Page } from "@playwright/test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export async function checkAccessibility(page: Page) {
  await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  const violations = await page.evaluate(async () => {
    const { violations } = await (window as any).axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
      },
    });
    return violations.map((v: any) => ({
      id: v.id,
      nodes: v.nodes.map((n: any) => ({
        target: n.target,
        summary: n.failureSummary,
      })),
    }));
  });
  expect(violations).toEqual([]);
}
