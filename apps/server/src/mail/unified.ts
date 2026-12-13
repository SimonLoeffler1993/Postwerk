import { compareSummaries, DEFAULT_MESSAGE_SORT, type MessageListDTO, type MessageSort, type UnifiedMessageListDTO } from '@postwerk/shared';

export type SourceResult = { accountId: string; result: PromiseSettledResult<MessageListDTO> };

/**
 * Führt die Listen mehrerer Postfächer zu einer Seite zusammen („Alle Posteingänge“).
 * Jede Quelle muss ab Offset 0 mindestens offset + limit Einträge geliefert haben,
 * damit die Seite in der gewählten Sortierung korrekt ist.
 */
export function mergeLists(
  sources: SourceResult[],
  offset: number,
  limit: number,
  sort: MessageSort = DEFAULT_MESSAGE_SORT,
): UnifiedMessageListDTO {
  const failed: string[] = [];
  const incompleteAccounts: string[] = [];
  const items: UnifiedMessageListDTO['items'] = [];
  let total = 0;
  for (const { accountId, result } of sources) {
    if (result.status === 'rejected') {
      if (!failed.includes(accountId)) failed.push(accountId);
      continue;
    }
    if (result.value.incomplete) incompleteAccounts.push(accountId);
    total += result.value.total;
    for (const m of result.value.items) items.push({ ...m, accountId });
  }
  items.sort((a, b) => compareSummaries(a, b, sort));
  const page = items.slice(offset, offset + limit);
  return { items: page, total, offset, hasMore: offset + page.length < total, failed, ...(incompleteAccounts.length ? { incomplete: true, incompleteAccounts } : {}) };
}
