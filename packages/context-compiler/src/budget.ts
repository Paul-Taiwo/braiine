import { citationsForSelectedItems } from "./citations.js";

type CitableRecord = { id: string };

export function selectEvidenceWithinBudget<
  F extends CitableRecord,
  D extends CitableRecord,
  T extends CitableRecord
>(facts: readonly F[], decisions: readonly D[], tasks: readonly T[], maxTokens: number) {
  const maxItems = Math.max(3, Math.floor(maxTokens / 45));
  const boundedFacts = facts.slice(0, Math.max(1, Math.floor(maxItems * 0.45)));
  const boundedDecisions = decisions.slice(0, Math.max(1, Math.floor(maxItems * 0.25)));
  const boundedTasks = tasks.slice(0, Math.max(1, Math.floor(maxItems * 0.3)));

  const citationsFor = () => citationsForSelectedItems(boundedFacts, boundedDecisions, boundedTasks);
  const estimateFor = (citations: ReturnType<typeof citationsForSelectedItems>) =>
    Math.ceil(JSON.stringify({ boundedFacts, boundedDecisions, boundedTasks, boundedCitations: citations }).length / 4);

  let citations = citationsFor();
  let estimatedTokens = estimateFor(citations);
  while (estimatedTokens > maxTokens) {
    // Only the tail of each ranked type may be removed. Of those tails, remove
    // the largest first so one oversized item does not evict several short ones.
    const removable = [
      { items: boundedTasks, refType: "task" },
      { items: boundedDecisions, refType: "decision" },
      { items: boundedFacts, refType: "fact" }
    ].filter(({ items }) => items.length > 0);
    if (removable.length === 0) break;
    removable.sort((left, right) => {
      const cost = (entry: typeof left) => {
        const item = entry.items[entry.items.length - 1];
        return JSON.stringify(item).length + `${entry.refType}://${item.id}`.length;
      };
      return cost(right) - cost(left);
    });
    removable[0].items.pop();
    citations = citationsFor();
    estimatedTokens = estimateFor(citations);
  }

  const droppedItems = facts.length + decisions.length + tasks.length
    - boundedFacts.length - boundedDecisions.length - boundedTasks.length;
  return {
    boundedFacts,
    boundedDecisions,
    boundedTasks,
    boundedCitations: citations,
    estimatedTokens,
    droppedItems,
    truncationApplied: droppedItems > 0 || estimatedTokens > maxTokens
  };
}
