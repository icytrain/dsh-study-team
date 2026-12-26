/**
 * A keyed queue of asynchronous tasks. Tasks enqueued under the same key run
 * one at a time in submission order, whichever way the previous one settled;
 * tasks under different keys never wait for each other.
 */

/**
 * Create a queue.
 *
 * @returns {{run: (key: string, task: () => Promise<any>) => Promise<any>,
 *   settled: (key: string) => Promise<void>, tails: Map<string, Promise<void>>}}
 *   `run(key, task)` enqueues `task` and returns a promise that settles like
 *   the task. `settled(key)` settles once every task enqueued so far under
 *   `key` has finished, without rejecting. `tails` holds, per key with pending
 *   work, a promise that never rejects; it is empty while nothing is pending.
 */
export function createQueue() {
  const tails = new Map()

  function run(key, task) {
    const pending = (tails.get(key) ?? Promise.resolve()).then(task, task)
    const tail = pending.catch(() => {})
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return pending
  }

  function settled(key) {
    return tails.get(key) ?? Promise.resolve()
  }

  return { run, settled, tails }
}
