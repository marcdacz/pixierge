import { expect, type Page } from "@playwright/test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export async function checkAccessibility(page: Page) {
  // Wait for any in-flight axe run (Storybook addon-a11y may run axe itself).
  await page.waitForFunction(() => (window as any).axe?._running !== true);

  // Only inject axe when it is not already available on the page.
  const hasAxe = await page.evaluate(
    () => typeof (window as any).axe?.run === "function",
  );
  if (!hasAxe) {
    await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
  }

  // Bounded retry: a concurrent axe run can throw "Axe is already running";
  // wait for it to settle, retry, and rethrow other errors or on timeout.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const running = await page.evaluate(
      () => (window as any).axe?._running === true,
    );
    if (running) {
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for axe to finish a prior run.");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    try {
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
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("Axe is already running")) {
        throw error;
      }
      if (Date.now() > deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
