import { compareSummaries, DEFAULT_MESSAGE_SORT, type MessageListDTO, type MessageSort, type MessageSummaryDTO, type UnifiedMessageListDTO, type UnifiedPageDTO } from '@postwerk/shared';

export type SourceResult = { accountId: string; result: PromiseSettledResult<MessageListDTO> };

/**
 * Führt die Treffer mehrerer Postfächer zu einer Seite zusammen (Suche).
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

/**
 * Eine Seite von „Alle Posteingänge“: Jede Quelle hat ab ihrer eigenen Position (`positions`) bis zu
 * `limit` Einträge geliefert. Verbraucht wird immer von vorne, daher geht beim Blättern nichts verloren
 * und jede Seite kostet gleich viel – egal wie weit unten.
 *
 * Ausgefallene Postfächer behalten ihre Position, die nächste Seite versucht sie erneut.
 */
export function mergePage(sources: SourceResult[], positions: number[], limit: number, sort: MessageSort = DEFAULT_MESSAGE_SORT): UnifiedPageDTO {
  const failed: string[] = [];
  const next = [...positions];
  let total = 0;
  const lists = sources.map(({ accountId, result }) => {
    if (result.status === 'rejected' || result.value.syncError) {
      if (!failed.includes(accountId)) failed.push(accountId);
    }
    if (result.status === 'rejected') return { accountId, items: [], keys: [], taken: 0, hasMore: false };
    total += result.value.total;
    const { items, hasMore } = result.value;
    return { accountId, items, keys: sortKeys(items, sort), taken: 0, hasMore };
  });

  const items: UnifiedPageDTO['items'] = [];
  while (items.length < limit) {
    let best = -1;
    lists.forEach((l, i) => {
      if (l.taken >= l.items.length) return;
      if (best < 0 || compareSummaries(l.keys[l.taken], lists[best].keys[lists[best].taken], sort) < 0) best = i;
    });
    if (best < 0) break;
    const l = lists[best];
    items.push({ ...l.items[l.taken++], accountId: l.accountId });
    next[best]++;
  }
  const hasMore = lists.some((l) => l.hasMore || l.taken < l.items.length);
  return { items, total, offset: positions.reduce((a, b) => a + b, 0), hasMore, failed, next: hasMore ? next : null };
}

/**
 * Vergleichswerte einer Quelle. IMAP liefert „nach Datum“ in Eingangsreihenfolge; eine alte, in den
 * Ordner verschobene Mail steht dort vor neueren. Damit sie diese nicht aufhält, zählt für jeden
 * Eintrag das neueste (aufsteigend: älteste) Datum ab seiner Stelle.
 */
function sortKeys(items: MessageSummaryDTO[], sort: MessageSort): MessageSummaryDTO[] {
  if (sort.field !== 'date') return items;
  const keys = [...items];
  for (let i = keys.length - 2; i >= 0; i--) {
    if (compareSummaries(keys[i + 1], keys[i], sort) < 0) keys[i] = { ...keys[i], date: keys[i + 1].date };
  }
  return keys;
}
