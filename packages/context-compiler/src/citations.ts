type CitableRecord = { id: string };

export function citationsForSelectedItems(
  facts: readonly CitableRecord[],
  decisions: readonly CitableRecord[],
  tasks: readonly CitableRecord[]
): Array<{ id: string; ref: string }> {
  return [
    ...facts.map(({ id }) => ({ id, ref: `fact://${id}` })),
    ...decisions.map(({ id }) => ({ id, ref: `decision://${id}` })),
    ...tasks.map(({ id }) => ({ id, ref: `task://${id}` }))
  ];
}
