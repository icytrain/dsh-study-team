/** A promise that the test settles by hand, with `resolve` and `reject` held
 * outside the constructor so a later step can trigger them. */
export function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
