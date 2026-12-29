import { AsyncLocalStorage } from 'node:async_hooks';

// Local calls may overlap or wait in a native input queue. Keep delivery
// evidence attached to the individual request, never to a shared desktop.
interface DispatchState { dispatched: boolean }
const current = new AsyncLocalStorage<DispatchState>();

export function trackDesktopDispatch<T>(state: DispatchState, work: () => Promise<T>): Promise<T> {
  return current.run(state, work);
}

/** Mark the first point where a native action can have an effect, after preflight. */
export function markDesktopDispatch() {
  const state = current.getStore();
  if (state) state.dispatched = true;
}
