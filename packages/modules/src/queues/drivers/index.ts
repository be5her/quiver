import type { QueueDriver, QueueKind } from '@quiver/core';

interface Loaded {
  driver: QueueDriver;
  /** Release every client of this kind. */
  closeAll(): Promise<void>;
}

/** Every broker Quiver talks to, by connection kind. Each client library loads with the first use of its kind. */
const LOADERS: Record<QueueKind, () => Promise<Loaded>> = {
  memory: async () => {
    const m = await import('./memory');
    return { driver: m.memoryDriver, closeAll: m.memoryCloseAll };
  },
  kafka: async () => {
    const m = await import('./kafka');
    return { driver: m.kafkaDriver, closeAll: m.kafkaCloseAll };
  },
  sqs: async () => {
    const m = await import('./sqs');
    return { driver: m.sqsDriver, closeAll: m.sqsCloseAll };
  },
  rabbit: async () => {
    const m = await import('./rabbit');
    return { driver: m.rabbitDriver, closeAll: m.rabbitCloseAll };
  },
};

const loaded = new Map<QueueKind, Promise<Loaded>>();

export async function driverOf(kind: QueueKind): Promise<QueueDriver> {
  let entry = loaded.get(kind);
  if (!entry) loaded.set(kind, (entry = LOADERS[kind]()));
  return (await entry).driver;
}

/** Release what the driver of this kind holds for a connection; a kind that was never used holds nothing. */
export async function closeConnection(kind: QueueKind, connectionId: string): Promise<void> {
  await (await loaded.get(kind))?.driver.close?.(connectionId);
}

/** Release every client of every kind that was used. */
export async function closeAllDrivers(): Promise<void> {
  await Promise.allSettled([...loaded.values()].map(async (entry) => (await entry).closeAll()));
}
