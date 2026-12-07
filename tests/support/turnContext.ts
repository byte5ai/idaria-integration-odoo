/**
 * Test-only turn context: a stand-in for the kernel's `turnContext`
 * (`@idaria/orchestrator`), which the tests used as the turn-id source for
 * `EntityRefBus`. The plugin never reads the turn id itself — it only calls
 * `entityRefBus.publish()`, and the bus tags each ref through its
 * `getCurrentTurnId` option. So the tests need a turn id per async call chain,
 * nothing more, and the kernel package is no longer a dev dependency
 * (ADR 0405).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface TurnFrame {
  readonly turnId: string;
  readonly turnDate: string;
}

const storage = new AsyncLocalStorage<TurnFrame>();

export const turnContext = {
  run<T>(frame: TurnFrame, fn: () => Promise<T>): Promise<T> {
    return storage.run(frame, fn);
  },
  currentTurnId(): string | undefined {
    return storage.getStore()?.turnId;
  },
};
