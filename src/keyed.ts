import { jsx, mount, type Child } from "./dom.ts";
import {
  batch,
  createRegionOwner,
  disposeOwner,
  effect,
  getOwner,
  onCleanup,
  runWithOwner,
  state,
  untrack,
  type Accessor,
  type ReactiveOwner,
  type Setter,
} from "./reactivity.ts";

export type Key = string | number | symbol;
export type KeyedRenderer<T> = (item: Accessor<T>, index: Accessor<number>) => Child;

type KeyedRecord<T, K extends Key> = {
  carrier: DocumentFragment;
  dispose: () => void;
  end: Comment;
  index: Accessor<number>;
  item: Accessor<T>;
  key: K;
  setIndex: Setter<number>;
  setItem: Setter<T>;
  start: Comment;
};

type Descriptor<T, K extends Key> = {
  index: number;
  item: T;
  key: K;
};

function createRecord<T, K extends Key>(
  owner: ReactiveOwner | undefined,
  descriptor: Descriptor<T, K>,
  render: KeyedRenderer<T>,
): KeyedRecord<T, K> {
  const [item, setItem] = state(descriptor.item);
  const [index, setIndex] = state(descriptor.index);
  const carrier = document.createDocumentFragment();
  const start = document.createComment("rect:keyed:item");
  const end = document.createComment("/rect:keyed:item");
  const itemOwner = createRegionOwner(owner);

  let child: Child;
  try {
    child = runWithOwner(itemOwner, () => untrack(() => render(item, index)));
  } catch (error) {
    disposeOwner(itemOwner);
    throw error;
  }

  let disposeDom: () => void;
  try {
    disposeDom = mount([start, child, end], carrier as unknown as Element);
  } catch (error) {
    try {
      mount(null, carrier as unknown as Element);
    } catch {
      // Preserve the original construction failure while making a best-effort DOM cleanup.
    }
    disposeOwner(itemOwner);
    throw error;
  }

  const dispose = () => {
    let firstError: unknown;
    let hasError = false;
    try {
      disposeDom();
    } catch (error) {
      firstError = error;
      hasError = true;
    }
    try {
      disposeOwner(itemOwner);
    } catch (error) {
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
    if (hasError) {
      throw firstError;
    }
  };

  return {
    carrier,
    dispose,
    end,
    index,
    item,
    key: descriptor.key,
    setIndex,
    setItem,
    start,
  };
}

function moveIntoCarrier<T, K extends Key>(record: KeyedRecord<T, K>): void {
  if (record.start.parentNode === record.carrier) {
    return;
  }

  let node: Node | null = record.start;
  let foundEnd = false;
  while (node) {
    const next: Node | null = node.nextSibling;
    record.carrier.appendChild(node);
    if (node === record.end) {
      foundEnd = true;
      break;
    }
    node = next;
  }

  if (!foundEnd) {
    throw new Error("Rect keyed collection lost an item boundary.");
  }
}

function disposeRecord<T, K extends Key>(record: KeyedRecord<T, K>): void {
  moveIntoCarrier(record);
  record.dispose();
}

/**
 * Records that can stay in place: a longest run of retained records whose order
 * did not change. Moving a DOM node drops its focus, so only the rest may move.
 */
function findStationaryRecords<T, K extends Key>(
  previous: readonly KeyedRecord<T, K>[],
  next: readonly KeyedRecord<T, K>[],
): Set<KeyedRecord<T, K>> {
  const previousPositions = new Map(previous.map((record, position) => [record, position]));
  // Longest increasing subsequence of previous positions, built from the end like
  // the DOM. heads[n] is the record with the highest position that starts a run of
  // length n + 1. When runs tie, this keeps a leading record, so the others are
  // inserted near the end of the parent, which browsers do much faster.
  const heads: { position: number; record: KeyedRecord<T, K> }[] = [];
  const successors = new Map<KeyedRecord<T, K>, KeyedRecord<T, K> | undefined>();

  for (let index = next.length - 1; index >= 0; index -= 1) {
    const record = next[index]!;
    const position = previousPositions.get(record);
    if (position === undefined) {
      continue;
    }

    let low = 0;
    let high = heads.length;
    if (high > 0 && heads[high - 1]!.position > position) {
      low = high;
    }
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (heads[middle]!.position > position) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    successors.set(record, heads[low - 1]?.record);
    heads[low] = { position, record };
  }

  const stationary = new Set<KeyedRecord<T, K>>();
  let record = heads.at(-1)?.record;
  while (record) {
    stationary.add(record);
    record = successors.get(record);
  }
  return stationary;
}

function createDescriptors<T, K extends Key>(
  items: readonly T[],
  keyOf: (item: T) => K,
): Descriptor<T, K>[] {
  return untrack(() => {
    const seen = new Set<K>();
    return items.map((item, index) => {
      const key = keyOf(item);
      if (seen.has(key)) {
        throw new Error(`Rect keyed() received duplicate key: ${String(key)}`);
      }
      seen.add(key);
      return { index, item, key };
    });
  });
}

function createRegion<T, K extends Key>(
  items: Accessor<readonly T[]>,
  keyOf: (item: T) => K,
  render: KeyedRenderer<T>,
): Child {
  const owner = getOwner();
  const fragment = document.createDocumentFragment();
  const start = document.createComment("rect:keyed");
  const end = document.createComment("/rect:keyed");
  fragment.appendChild(start);
  fragment.appendChild(end);

  let recordsByKey = new Map<K, KeyedRecord<T, K>>();
  let orderedRecords: KeyedRecord<T, K>[] = [];

  const reconcile = () => {
    const descriptors = createDescriptors(items(), keyOf);
    const prepared = new Map<K, KeyedRecord<T, K>>();

    try {
      for (const descriptor of descriptors) {
        if (recordsByKey.has(descriptor.key)) {
          continue;
        }
        prepared.set(descriptor.key, createRecord(owner, descriptor, render));
      }
    } catch (error) {
      for (const record of prepared.values()) {
        disposeRecord(record);
      }
      throw error;
    }

    const parent = end.parentNode;
    if (!parent) {
      for (const record of prepared.values()) {
        disposeRecord(record);
      }
      throw new Error("Rect keyed collection lost its DOM boundary.");
    }

    const nextKeys = new Set(descriptors.map((descriptor) => descriptor.key));
    for (const record of orderedRecords) {
      if (!nextKeys.has(record.key)) {
        disposeRecord(record);
      }
    }

    const nextRecords: KeyedRecord<T, K>[] = [];
    const nextRecordsByKey = new Map<K, KeyedRecord<T, K>>();
    for (const descriptor of descriptors) {
      const retained = recordsByKey.get(descriptor.key);
      const record = retained ?? prepared.get(descriptor.key);
      if (!record) {
        throw new Error("Rect keyed collection could not resolve a prepared item.");
      }

      if (retained) {
        record.setItem(() => descriptor.item);
        record.setIndex(descriptor.index);
      }
      nextRecords.push(record);
      nextRecordsByKey.set(descriptor.key, record);
    }

    const stationary = findStationaryRecords(orderedRecords, nextRecords);
    let reference: Node = end;
    for (let index = nextRecords.length - 1; index >= 0; index -= 1) {
      const record = nextRecords[index]!;
      if (!stationary.has(record)) {
        moveIntoCarrier(record);
        parent.insertBefore(record.carrier, reference);
      }
      reference = record.start;
    }

    orderedRecords = nextRecords;
    recordsByKey = nextRecordsByKey;
  };

  const stop = effect(() => batch(reconcile));

  onCleanup(() => {
    stop();
    const records = orderedRecords;
    orderedRecords = [];
    recordsByKey = new Map();

    let firstError: unknown;
    let hasError = false;
    for (const record of records) {
      try {
        disposeRecord(record);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  });

  return fragment;
}

export function keyed<T, K extends Key>(
  items: Accessor<readonly T[]>,
  keyOf: (item: T) => K,
  render: KeyedRenderer<T>,
): Node {
  return jsx(() => createRegion(items, keyOf, render), null);
}
